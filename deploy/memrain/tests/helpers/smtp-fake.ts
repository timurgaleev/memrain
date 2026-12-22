/**
 * A fake SMTP server on 127.0.0.1 for the email transport tests: plain with
 * STARTTLS, or implicit TLS, AUTH PLAIN and LOGIN, and a scripted reply per
 * stage. After STARTTLS the clear socket is piped to an internal TLS
 * server that carries on the same session (Bun cannot wrap an accepted
 * socket in TLS on the server side). It records each session's commands (AUTH arguments as sent), the
 * decoded credentials and the DATA it received. Certificates come from a
 * throwaway CA made with the openssl CLI.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect as netConnect, createServer as netServer, type Server, type Socket } from "node:net";
import { createServer as tlsServer } from "node:tls";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TestCerts {
  ca: string;
  key: string;
  cert: string;
  dir: string;
}

/** A CA and a leaf for `name` (and 127.0.0.1), valid two days. */
export function makeSmtpCerts(name: string): TestCerts {
  const dir = mkdtempSync(join(tmpdir(), "memrain-smtp-tls-"));
  const run = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  run("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=memrain smtp test CA");
  run("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", `/CN=${name}`);
  writeFileSync(join(dir, "ext.cnf"), `subjectAltName=DNS:${name}\n`);
  run("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "2", "-extfile", "ext.cnf");
  return { ca: readFileSync(join(dir, "ca.pem"), "utf8"), key: readFileSync(join(dir, "leaf.key"), "utf8"), cert: readFileSync(join(dir, "leaf.pem"), "utf8"), dir };
}

export function removeCerts(c: TestCerts): void {
  rmSync(c.dir, { recursive: true, force: true });
}

export interface FakeSmtpOptions {
  certs: TestCerts;
  mode: "starttls" | "tls" | "plain";
  /** Offer STARTTLS in EHLO (plain mode). Default true. */
  offerStarttls?: boolean;
  auth?: Array<"PLAIN" | "LOGIN">;
  /** The accepted credentials; anything else gets 535. */
  user?: string;
  password?: string;
  replies?: Partial<Record<"mail" | "rcpt" | "data" | "message", string>>;
  /** Bytes sent right after the 220 to STARTTLS, in the clear (an injection attempt). */
  injectAfterStarttls?: string;
  /** Never answer the greeting. */
  silent?: boolean;
  /** Take the message, then drop the connection without the final reply. */
  dropAfterMessage?: boolean;
}

export interface FakeSession {
  commands: string[];
  tls: boolean;
  credentials: { user: string; password: string } | null;
  data: string | null;
}

export interface FakeSmtp {
  port: number;
  sessions: FakeSession[];
  close(): Promise<void>;
}

export async function startFakeSmtp(opts: FakeSmtpOptions): Promise<FakeSmtp> {
  const sessions: FakeSession[] = [];
  const sockets = new Set<Socket>();
  const upgrades: FakeSession[] = [];
  const inner = tlsServer({ key: opts.certs.key, cert: opts.certs.cert }, (sock) => handle(sock, true, upgrades.shift()));
  await new Promise<void>((r) => inner.listen(0, "127.0.0.1", r));
  const innerPort = (inner.address() as AddressInfo).port;
  const handle = (raw: Socket, startTls: boolean, resumed?: FakeSession) => {
    sockets.add(raw);
    const s: FakeSession = resumed ?? { commands: [], tls: startTls, credentials: null, data: null };
    if (!resumed) sessions.push(s);
    const sock: Socket = raw;
    let buf = "";
    let inData = false;
    let dataBuf = "";
    let loginStep: 0 | 1 | 2 = 0;
    let loginUser = "";
    const say = (line: string) => sock.write(`${line}\r\n`);
    const check = (user: string, password: string) => {
      s.credentials = { user, password };
      say(user === opts.user && password === opts.password ? "235 2.7.0 ok" : "535 5.7.8 bad credentials");
    };
    const onLine = (line: string) => {
      if (inData) {
        if (line === ".") {
          inData = false;
          s.data = dataBuf;
          if (opts.dropAfterMessage) sock.destroy();
          else say(opts.replies?.message ?? "250 2.0.0 queued");
        } else dataBuf += `${line.startsWith("..") ? line.slice(1) : line}\r\n`;
        return;
      }
      s.commands.push(line);
      if (loginStep === 1) {
        loginUser = Buffer.from(line, "base64").toString("utf8");
        loginStep = 2;
        say("334 UGFzc3dvcmQ6");
        return;
      }
      if (loginStep === 2) {
        loginStep = 0;
        check(loginUser, Buffer.from(line, "base64").toString("utf8"));
        return;
      }
      const verb = line.split(" ")[0]!.toUpperCase();
      if (verb === "EHLO") {
        const caps = ["250-fake.example.test"];
        if (opts.mode === "starttls" && !s.tls && opts.offerStarttls !== false) caps.push("250-STARTTLS");
        if (opts.auth?.length && (s.tls || opts.mode === "plain")) caps.push(`250-AUTH ${opts.auth.join(" ")}`);
        caps.push("250 8BITMIME");
        sock.write(`${caps.join("\r\n")}\r\n`);
      } else if (verb === "STARTTLS") {
        say(`220 2.0.0 go ahead${opts.injectAfterStarttls ? `\r\n${opts.injectAfterStarttls}` : ""}`);
        raw.removeAllListeners("data");
        s.tls = true;
        upgrades.push(s);
        const up = netConnect({ host: "127.0.0.1", port: innerPort });
        sockets.add(up);
        up.on("error", () => {});
        raw.pipe(up);
        up.pipe(raw);
      } else if (verb === "AUTH") {
        const [, mech, arg] = line.split(" ");
        if (mech?.toUpperCase() === "PLAIN" && arg) {
          const [, user, password] = Buffer.from(arg, "base64").toString("utf8").split("\0");
          check(user ?? "", password ?? "");
        } else if (mech?.toUpperCase() === "LOGIN") {
          loginStep = 1;
          say("334 VXNlcm5hbWU6");
        } else say("504 5.5.4 unknown mechanism");
      } else if (verb === "MAIL") say(opts.replies?.mail ?? "250 2.1.0 ok");
      else if (verb === "RCPT") say(opts.replies?.rcpt ?? "250 2.1.5 ok");
      else if (verb === "DATA") {
        const r = opts.replies?.data ?? "354 go ahead";
        say(r);
        if (r.startsWith("354")) {
          inData = true;
          dataBuf = "";
        }
      } else if (verb === "QUIT") {
        say("221 bye");
        sock.end();
      } else say("502 5.5.1 unknown");
    };
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("latin1");
      let i: number;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        onLine(line);
      }
    };
    sock.on("data", onData);
    sock.on("error", () => {});
    if (!opts.silent && !resumed) say("220 fake.example.test ESMTP");
  };
  const server: Server = opts.mode === "tls"
    ? tlsServer({ key: opts.certs.key, cert: opts.certs.cert }, (sock) => handle(sock, true))
    : netServer((sock) => handle(sock, false));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as AddressInfo).port,
    sessions,
    close: () => new Promise<void>((r) => {
      for (const s of sockets) s.destroy();
      inner.close();
      server.close(() => r());
    }),
  };
}
