/**
 * Minimal SMTP submission (RFC 5321, 3207, 4954): one message to one
 * recipient per connection, over implicit TLS (port 465) or STARTTLS
 * (587/25), with AUTH PLAIN or LOGIN. Written here rather than taken from a
 * mail library because the digest needs only this path, and the connection
 * must go to an address that was checked: the host is resolved once, a
 * loopback, private or link-local answer is refused (unless a local relay is
 * explicitly allowed), and the socket connects to one of those addresses (the
 * next one when the first does not answer) with the
 * host name kept for SNI and the certificate check, so a name that changes
 * its answer cannot steer the password to another server.
 *
 * TLS certificates are always verified. STARTTLS is required when the
 * security is starttls: a server that does not offer it is refused, never
 * used in the clear. Bytes the server sends ahead of the TLS handshake are
 * refused (command injection across STARTTLS). Every wait has a timeout and
 * the whole exchange a deadline. Replies map to fixed codes: 5xx is
 * permanent, 4xx and network trouble temporary. Nothing here logs, and no
 * reply text or credential is returned.
 */
import { connect as netConnect, isIP, type Socket } from "node:net";
import { connect as tlsConnect, type ConnectionOptions, type TLSSocket } from "node:tls";
import { privateHost, systemLookup, type AddressLookup } from "../notifications/egress.ts";

export type SmtpSecurity = "starttls" | "tls" | "none";

export interface SmtpOptions {
  host: string;
  port: number;
  security: SmtpSecurity;
  user: string | null;
  password: string | null;
  /** Our name in EHLO. */
  heloName: string;
  /** A private or loopback server is allowed (a local relay); `none` also needs a loopback address. */
  allowPrivate: boolean;
  lookup?: AddressLookup;
  /** Replaces the trusted roots; only a test passes it. */
  ca?: string;
  connectTimeoutMs?: number;
  replyTimeoutMs?: number;
  totalTimeoutMs?: number;
}

export type SmtpResult = { ok: true } | { ok: false; code: string; permanent: boolean; reply?: number };

const CONNECT_TIMEOUT_MS = 15_000;
const REPLY_TIMEOUT_MS = 30_000;
const TOTAL_TIMEOUT_MS = 90_000;
/** How many of the host's addresses are tried when one does not answer. */
const MAX_ADDRESSES = 3;
const MAX_LINE = 4096;
const MAX_LINES = 200;

class SmtpFailure extends Error {
  constructor(readonly code: string, readonly permanent: boolean, readonly reply?: number) {
    super(code);
  }
}

const temporary = (code: string) => new SmtpFailure(code, false);
const permanent = (code: string) => new SmtpFailure(code, true);

/**
 * What a reply at `stage` means: 5xx is a permanent `<stage>_rejected`, 4xx a temporary `deferred`. A recipient
 * refused for policy (5.7.x, "relay access denied") says what this account may send, not that the address is bad.
 */
function refusal(stage: string, reply: number, text: string): SmtpFailure {
  if (stage === "recipient" && reply >= 500 && reply < 600 && /^5\.7\.\d|\brelay/i.test(text)) return new SmtpFailure("relay_denied", true, reply);
  if (reply >= 500 && reply < 600) return new SmtpFailure(`${stage}_rejected`, true, reply);
  if (reply >= 400 && reply < 500) return new SmtpFailure("deferred", false, reply);
  return new SmtpFailure("protocol_error", false, reply);
}

function isLoopback(address: string): boolean {
  const a = address.toLowerCase();
  return /^127\./.test(a) || a === "::1" || a === "::ffff:127.0.0.1";
}

/** The addresses to connect to, all checked, in the resolver's order; a code when they may not be used. */
async function resolve(opts: SmtpOptions): Promise<Array<{ address: string; family: number }>> {
  const bare = opts.host.replace(/^\[|\]$/g, "");
  let answers: Array<{ address: string; family: number }>;
  if (isIP(bare)) answers = [{ address: bare, family: isIP(bare) }];
  else {
    try {
      answers = await (opts.lookup ?? systemLookup)(bare);
    } catch {
      throw temporary("dns_failed");
    }
  }
  if (answers.length === 0) throw temporary("dns_failed");
  const isPrivate = privateHost(bare) || answers.some(a => privateHost(a.address));
  if (isPrivate && !opts.allowPrivate) throw permanent("private_host");
  if (opts.security === "none" && !(opts.allowPrivate && answers.every(a => isLoopback(a.address)))) throw permanent("plaintext_refused");
  return answers.slice(0, MAX_ADDRESSES);
}

/** Reads CRLF lines off whichever socket is current and hands out whole replies. */
class ReplyReader {
  private buf = "";
  private lines: string[] = [];
  private waiter: (() => void) | null = null;
  private failed: SmtpFailure | null = null;

  attach(sock: Socket): void {
    sock.on("data", (chunk: Buffer) => {
      this.buf += chunk.toString("latin1");
      for (let i = this.buf.indexOf("\n"); i >= 0; i = this.buf.indexOf("\n")) {
        this.lines.push(this.buf.slice(0, i).replace(/\r$/, ""));
        this.buf = this.buf.slice(i + 1);
      }
      if (this.buf.length > MAX_LINE || this.lines.length > MAX_LINES) this.fail(temporary("protocol_error"));
      this.wake();
    });
    sock.on("error", () => this.fail(temporary("network")));
    sock.on("close", () => this.fail(temporary("connection_closed")));
  }

  /** Nothing waits unread: anything here before a TLS handshake would be read as if it came over TLS. */
  idle(): boolean {
    return this.buf === "" && this.lines.length === 0;
  }

  detach(sock: Socket): void {
    sock.removeAllListeners("data");
    sock.removeAllListeners("error");
    sock.removeAllListeners("close");
  }

  private fail(e: SmtpFailure): void {
    this.failed ??= e;
    this.wake();
  }

  private wake(): void {
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }

  /** The next whole reply: its code and its lines' text (`250-A`, `250 B` gives ["A", "B"]). */
  async reply(timeoutMs: number): Promise<{ code: number; lines: string[] }> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const end = this.lines.findIndex(l => !/^\d{3}-/.test(l));
      if (end >= 0) {
        const got = this.lines.splice(0, end + 1);
        const last = got[got.length - 1]!;
        if (!/^\d{3}(?: |$)/.test(last)) throw temporary("protocol_error");
        return { code: Number(last.slice(0, 3)), lines: got.map(l => l.slice(4)) };
      }
      if (this.failed) throw this.failed;
      const left = deadline - Date.now();
      if (left <= 0) throw temporary("timeout");
      await new Promise<void>((r) => {
        const t = setTimeout(() => {
          this.waiter = null;
          r();
        }, left);
        this.waiter = () => {
          clearTimeout(t);
          r();
        };
      });
    }
  }
}

function connectPlain(address: string, family: number, port: number, timeoutMs: number): Promise<Socket> {
  return new Promise((resolveSock, reject) => {
    const sock = netConnect({ host: address, port, family });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(temporary("timeout"));
    }, timeoutMs);
    sock.once("connect", () => {
      clearTimeout(timer);
      sock.removeAllListeners("error");
      resolveSock(sock);
    });
    sock.once("error", () => {
      clearTimeout(timer);
      reject(temporary("connect_failed"));
    });
  });
}

function connectTls(opts: ConnectionOptions, timeoutMs: number): Promise<TLSSocket> {
  return new Promise((resolveSock, reject) => {
    const sock = tlsConnect({ ...opts, rejectUnauthorized: true });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(temporary("timeout"));
    }, timeoutMs);
    sock.once("secureConnect", () => {
      clearTimeout(timer);
      sock.removeAllListeners("error");
      if (!sock.authorized) {
        sock.destroy();
        reject(permanent("tls_failed"));
        return;
      }
      resolveSock(sock);
    });
    sock.once("error", (e: Error & { code?: string }) => {
      clearTimeout(timer);
      sock.destroy();
      // A certificate that does not verify will not verify on the next try either; a reset might.
      const cert = /CERT|SELF_SIGNED|ALTNAME|HOSTNAME|UNABLE_TO|VERIFY/i.test(`${e.code ?? ""} ${e.message}`);
      reject(cert ? permanent("tls_failed") : temporary("connect_failed"));
    });
  });
}

/** The mechanisms an EHLO reply offers for AUTH, upper-case. */
function authMechanisms(ehlo: string[]): Set<string> {
  const line = ehlo.find(l => /^AUTH[ =]/i.test(l));
  return new Set((line ?? "").slice(5).toUpperCase().split(/\s+/).filter(Boolean));
}

const hasExtension = (ehlo: string[], name: string) => ehlo.some(l => l.toUpperCase().split(/\s+/)[0] === name);

/** DATA content with every line that starts with a dot doubled, ended by the lone dot. */
export function dotStuff(data: string): string {
  const body = data.endsWith("\r\n") ? data : `${data}\r\n`;
  return `${body.replace(/(^|\r\n)\./g, "$1..")}.\r\n`;
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

/** Send one message; never throws. */
export async function smtpSend(opts: SmtpOptions, envelope: { from: string; to: string }, data: string): Promise<SmtpResult> {
  let sock: Socket | null = null;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  // Once the message is written, a lost reply leaves its delivery unknown: the caller must not send it again.
  let messageWritten = false;
  // Set once the caller has its answer: a lookup or connection that finishes later must not go on to send.
  let ended = false;
  const stopIfEnded = () => {
    if (!ended) return;
    sock?.destroy();
    throw temporary("timeout");
  };
  const run = async (): Promise<void> => {
    const targets = await resolve(opts);
    stopIfEnded();
    const connectMs = opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    const replyMs = opts.replyTimeoutMs ?? REPLY_TIMEOUT_MS;
    const bare = opts.host.replace(/^\[|\]$/g, "");
    const tlsBase: ConnectionOptions = {
      ...(isIP(bare) ? {} : { servername: bare }),
      ...(opts.ca ? { ca: opts.ca } : {}),
      minVersion: "TLSv1.2",
    };
    const reader = new ReplyReader();
    for (const [i, target] of targets.entries()) {
      try {
        sock = opts.security === "tls"
          ? await connectTls({ ...tlsBase, host: target.address, port: opts.port }, connectMs)
          : await connectPlain(target.address, target.family, opts.port, connectMs);
        break;
      } catch (e) {
        stopIfEnded();
        // Only an address that does not answer is passed over; a certificate that fails is an answer.
        if (i === targets.length - 1 || !(e instanceof SmtpFailure) || e.permanent) throw e;
      }
    }
    stopIfEnded();
    if (sock === null) throw temporary("connect_failed");
    reader.attach(sock);
    const send = (line: string) => {
      sock!.write(`${line}\r\n`);
    };
    const expect = async (stage: string, ok: (code: number) => boolean) => {
      const r = await reader.reply(replyMs);
      if (!ok(r.code)) throw refusal(stage, r.code, r.lines.join(" "));
      return r;
    };
    await expect("greeting", c => c === 220);
    send(`EHLO ${opts.heloName}`);
    let ehlo = (await expect("ehlo", c => c === 250)).lines;
    if (opts.security === "starttls") {
      if (!hasExtension(ehlo, "STARTTLS")) throw permanent("starttls_unavailable");
      send("STARTTLS");
      await expect("starttls", c => c === 220);
      if (!reader.idle()) throw permanent("protocol_error");
      reader.detach(sock);
      sock = await connectTls({ ...tlsBase, socket: sock }, connectMs);
      stopIfEnded();
      reader.attach(sock);
      send(`EHLO ${opts.heloName}`);
      ehlo = (await expect("ehlo", c => c === 250)).lines;
    }
    if (opts.user !== null && opts.user !== "") {
      if (opts.password === null || opts.password === "") throw permanent("password_missing");
      const mechs = authMechanisms(ehlo);
      if (mechs.has("PLAIN")) {
        send(`AUTH PLAIN ${b64(`\0${opts.user}\0${opts.password}`)}`);
        await expect("auth", c => c === 235);
      } else if (mechs.has("LOGIN")) {
        send("AUTH LOGIN");
        await expect("auth", c => c === 334);
        send(b64(opts.user));
        await expect("auth", c => c === 334);
        send(b64(opts.password));
        await expect("auth", c => c === 235);
      } else {
        throw permanent("auth_unsupported");
      }
    }
    send(`MAIL FROM:<${envelope.from}>`);
    await expect("sender", c => c === 250);
    send(`RCPT TO:<${envelope.to}>`);
    await expect("recipient", c => c === 250 || c === 251);
    send("DATA");
    await expect("data", c => c === 354);
    messageWritten = true;
    sock.write(dotStuff(data));
    await expect("message", c => c === 250);
    send("QUIT");
  };
  try {
    await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        deadlineTimer = setTimeout(() => reject(temporary("timeout")), opts.totalTimeoutMs ?? TOTAL_TIMEOUT_MS);
      }),
    ]);
    return { ok: true };
  } catch (e) {
    if (messageWritten && !(e instanceof SmtpFailure && e.reply !== undefined)) return { ok: false, code: "uncertain", permanent: false };
    if (e instanceof SmtpFailure) return { ok: false, code: e.code, permanent: e.permanent, ...(e.reply !== undefined ? { reply: e.reply } : {}) };
    return { ok: false, code: "network", permanent: false };
  } finally {
    ended = true;
    clearTimeout(deadlineTimer);
    (sock as Socket | null)?.end();
    (sock as Socket | null)?.destroy();
  }
}
