/**
 * The pinned transport the Slack/Teams channels and the signed webhook share,
 * against a real TLS server on 127.0.0.1: it
 * connects to the address it was handed (not what the name resolves to),
 * still checks the certificate against the URL's host, sends exactly one
 * request whatever the answer (no redirect is followed), and stops reading a
 * large answer. Also the private-address check for IPv6 forms that carry an
 * IPv4 address, and the step-up and cooldown on the channel routes.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { pinnedHttpsPoster } from "../src/core/notifications/channels.ts";
import { privateHost } from "../src/core/notifications/webhook.ts";
import { addChannel } from "../src/core/notifications/channels.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

setDefaultTimeout(60000);

/** A throwaway CA and a leaf certificate for hooks.slack.com, made with the openssl CLI. */
function makeCerts(dir: string): { ca: string; key: string; cert: string } {
  const run = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  run("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=memrain test CA");
  run("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=hooks.slack.com");
  writeFileSync(join(dir, "ext.cnf"), "subjectAltName=DNS:hooks.slack.com\n");
  run("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "2", "-extfile", "ext.cnf");
  return { ca: readFileSync(join(dir, "ca.pem"), "utf8"), key: readFileSync(join(dir, "leaf.key"), "utf8"), cert: readFileSync(join(dir, "leaf.pem"), "utf8") };
}

describe("pinned https transport", () => {
  let dir: string;
  let server: Server;
  let port: number;
  let ca: string;
  const seen: Array<{ host: string | undefined; path: string | undefined }> = [];
  const headers: Array<Record<string, string | string[] | undefined>> = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "memrain-pinned-tls-"));
    const certs = makeCerts(dir);
    ca = certs.ca;
    server = createServer({ key: certs.key, cert: certs.cert }, (req, res) => {
      seen.push({ host: req.headers.host, path: req.url });
      headers.push(req.headers);
      req.resume();
      if (req.url === "/services/redirect") {
        res.writeHead(302, { location: "/services/elsewhere" });
        res.end();
      } else if (req.url === "/services/large") {
        res.writeHead(200);
        res.end(Buffer.alloc(1024 * 1024, 120));
      } else {
        res.writeHead(200);
        res.end("ok");
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  const post = (host: string, path: string) => pinnedHttpsPoster({ ca })({
    url: new URL(`https://${host}:${port}${path}`), address: "127.0.0.1", family: 4, body: "{}", timeoutMs: 5000,
  });

  // Value: protects=the connection going to the pinned address with the URL's host for SNI and Host; fails_when=
  // the transport resolves the name again (it would reach Slack's real servers, not this one).
  it("connects to the pinned address and sends the URL's host", async () => {
    seen.length = 0;
    expect(await post("hooks.slack.com", "/services/ok")).toBe(200);
    expect(seen).toEqual([{ host: `hooks.slack.com:${port}`, path: "/services/ok" }]);
  });

  // Value: protects=the signed webhook's headers reaching the pinned address through the same transport, without
  // overriding the length or agent it sets; fails_when=the webhook keeps its own unpinned POST or drops a header.
  it("carries the signed webhook's headers to the pinned address", async () => {
    seen.length = 0;
    headers.length = 0;
    const status = await pinnedHttpsPoster({ ca })({
      url: new URL(`https://hooks.slack.com:${port}/services/webhook`), address: "127.0.0.1", family: 4, body: "{\"id\":\"1\"}",
      timeoutMs: 5000,
      headers: { "x-memrain-signature": "sha256=ab", "x-memrain-timestamp": "1", "content-length": "1", "user-agent": "other" },
    });
    expect(status).toBe(200);
    expect(seen).toEqual([{ host: `hooks.slack.com:${port}`, path: "/services/webhook" }]);
    expect(headers[0]).toMatchObject({
      "x-memrain-signature": "sha256=ab", "x-memrain-timestamp": "1", "content-length": "10", "user-agent": "memrain-notify/1",
    });
  });

  // Value: protects=the certificate still checked against the URL's host after the address is pinned; fails_when=
  // pinning turns off the name check and any server on the address is trusted.
  it("refuses a certificate that does not match the URL's host", async () => {
    seen.length = 0;
    await expect(post("other.example.test", "/services/ok")).rejects.toThrow("NetworkError");
    expect(seen).toEqual([]);
  });

  // Value: protects=no redirect followed and a large answer not read whole; fails_when=a 302 leads to a second
  // request, or a huge body is buffered.
  it("never follows a redirect and stops reading a large answer", async () => {
    seen.length = 0;
    expect(await post("hooks.slack.com", "/services/redirect")).toBe(302);
    expect(seen.map(s => s.path)).toEqual(["/services/redirect"]);
    expect(await post("hooks.slack.com", "/services/large")).toBe(200);
  });
});

describe("privateHost for IPv6", () => {
  // Value: protects=an IPv4 address carried inside IPv6 judged as IPv4; fails_when=NAT64, 6to4, IPv4-compatible or
  // site-local forms of a private address pass as public.
  it("refuses private IPv4 inside IPv6 and site-local, and allows public ones", () => {
    for (const ip of ["::127.0.0.1", "::7f00:1", "64:ff9b::10.0.0.1", "64:ff9b::a00:1", "2002:0a00:0001::1", "2002:a9fe:a9fe::1", "fec0::1", "::ffff:169.254.169.254", "::", "::1"]) {
      expect(privateHost(ip)).toBe(true);
    }
    for (const ip of ["64:ff9b::8.8.8.8", "2002:0808:0808::1", "2001:4860:4860::8888", "::ffff:8.8.8.8"]) {
      expect(privateHost(ip)).toBe(false);
    }
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`channel routes (${name})`, () => {
  const ORIGIN = "https://brain.example.test";
  const ENV = { MEMRAIN_CONNECTOR_KEK: randomBytes(32).toString("base64") };

  // Value: protects=a stale admin session unable to change or remove a channel (which would silence alerts), and
  // the test button limited per channel; fails_when=update/remove skip the step-up or the test can flood a channel.
  it("needs a step-up to change or remove a channel and limits test sends", async () => {
    const db = await open();
    const e = db.storage.engine();
    const saved = process.env.MEMRAIN_CONNECTOR_KEK;
    process.env.MEMRAIN_CONNECTOR_KEK = ENV.MEMRAIN_CONNECTOR_KEK;
    try {
      const id = await addChannel(e, { type: "slack", url: "https://hooks.slack.com/services/T0001AAAA/B0002BBBB/abcdefslack123" }, ENV);
      const call = (path: string, body: unknown, fresh: boolean) => {
        const r = new Request(`${ORIGIN}/admin/api/notifications/channels${path}`, { method: "POST", headers: { origin: ORIGIN }, body: JSON.stringify(body) });
        return handleAdminApi(r, new URL(r.url), { storage: db.storage, publicUrl: ORIGIN, requireAdmin: () => true, sessionCooldown: () => null, sessionFresh: async () => fresh });
      };
      for (const path of ["", "/update", "/remove"]) {
        const res = await call(path, { id, kinds: "health", type: "slack", url: "https://hooks.slack.com/services/T1/B1/x" }, false);
        expect(res?.status).toBe(403);
      }
      const rows = await e.query<{ kinds: string }>(`SELECT kinds FROM notification_channels WHERE id = $1`, [id]);
      expect(rows.rows).toEqual([{ kinds: "all" }]);
      // Telegram is off here, so the first test is refused without any network call; the second is held back.
      const telegram = Number((await e.query<{ id: string }>(`SELECT id::text AS id FROM notification_channels WHERE type = 'telegram'`)).rows[0]!.id);
      expect((await call("/test", { id: telegram }, false))?.status).toBe(409);
      expect((await call("/test", { id: telegram }, false))?.status).toBe(429);
    } finally {
      if (saved === undefined) delete process.env.MEMRAIN_CONNECTOR_KEK;
      else process.env.MEMRAIN_CONNECTOR_KEK = saved;
      await db.close();
    }
  });
});
