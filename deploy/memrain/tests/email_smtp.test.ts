/**
 * The SMTP client against a fake server on 127.0.0.1 (tests/helpers/smtp-fake.ts):
 * STARTTLS and implicit TLS with the certificate checked against the host
 * name, AUTH PLAIN and LOGIN, the DATA it sends, and how replies map to
 * codes (5xx permanent, 4xx temporary). A private address is refused unless
 * a local relay is allowed, plaintext only to loopback, a server without
 * STARTTLS is never used in the clear, and bytes injected before the TLS
 * handshake end the session.
 * Value: protects=the password only ever crosses a verified TLS connection to the checked address; fails_when=a
 * downgrade, a wrong certificate or a private host is accepted, or a reply maps to the wrong class; why_new=a new
 * transport; seam=net/tls sockets
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { dotStuff, smtpSend, type SmtpOptions } from "../src/core/email/smtp.ts";
import { makeSmtpCerts, removeCerts, startFakeSmtp, type FakeSmtp, type FakeSmtpOptions, type TestCerts } from "./helpers/smtp-fake.ts";

setDefaultTimeout(60_000);

const HOST = "smtp.example.test";
const lookup = async () => [{ address: "127.0.0.1", family: 4 }];
const DATA = "Subject: hi\r\n\r\n.leading dot\r\nbody\r\n";

let certs: TestCerts;
beforeAll(() => {
  certs = makeSmtpCerts(HOST);
});
afterAll(() => removeCerts(certs));

async function withServer(o: Omit<FakeSmtpOptions, "certs">, fn: (s: FakeSmtp) => Promise<void>): Promise<void> {
  const s = await startFakeSmtp({ certs, ...o });
  try {
    await fn(s);
  } finally {
    await s.close();
  }
}

const opts = (port: number, o: Partial<SmtpOptions> = {}): SmtpOptions => ({
  host: HOST, port, security: "starttls", user: "mailer", password: "s3cret-pass", heloName: "brain.example.com",
  allowPrivate: true, lookup, ca: certs.ca, replyTimeoutMs: 5000, connectTimeoutMs: 5000, totalTimeoutMs: 15000, ...o,
});
const env = { from: "digest@example.com", to: "ann@example.org" };

describe("smtp client", () => {
  it("upgrades with STARTTLS, authenticates with PLAIN over TLS only, and sends the dot-stuffed message", async () => {
    await withServer({ mode: "starttls", auth: ["PLAIN", "LOGIN"], user: "mailer", password: "s3cret-pass" }, async (s) => {
      expect(await smtpSend(opts(s.port), env, DATA)).toEqual({ ok: true });
      const sess = s.sessions[0]!;
      expect(sess.tls).toBe(true);
      expect(sess.credentials).toEqual({ user: "mailer", password: "s3cret-pass" });
      // The AUTH line came after STARTTLS: nothing secret was sent in the clear.
      const starttls = sess.commands.indexOf("STARTTLS");
      const auth = sess.commands.findIndex((c) => c.startsWith("AUTH"));
      expect(starttls).toBeGreaterThanOrEqual(0);
      expect(auth).toBeGreaterThan(starttls);
      expect(sess.commands).toContain("MAIL FROM:<digest@example.com>");
      expect(sess.commands).toContain("RCPT TO:<ann@example.org>");
      expect(sess.data).toBe(DATA);
    });
  });

  it("speaks implicit TLS and AUTH LOGIN", async () => {
    await withServer({ mode: "tls", auth: ["LOGIN"], user: "mailer", password: "s3cret-pass" }, async (s) => {
      expect(await smtpSend(opts(s.port, { security: "tls" }), env, DATA)).toEqual({ ok: true });
      expect(s.sessions[0]!.credentials).toEqual({ user: "mailer", password: "s3cret-pass" });
      expect(s.sessions[0]!.commands).toContain("AUTH LOGIN");
    });
  });

  it("refuses a certificate for another name, and a server that does not offer STARTTLS", async () => {
    await withServer({ mode: "tls", auth: ["PLAIN"], user: "mailer", password: "s3cret-pass" }, async (s) => {
      const r = await smtpSend(opts(s.port, { security: "tls", host: "other.example.test" }), env, DATA);
      expect(r).toMatchObject({ ok: false, code: "tls_failed", permanent: true });
      const unknownCa = await smtpSend(opts(s.port, { security: "tls", ca: undefined }), env, DATA);
      expect(unknownCa).toMatchObject({ ok: false, code: "tls_failed" });
      expect(s.sessions.every((x) => x.credentials === null)).toBe(true);
    });
    await withServer({ mode: "starttls", offerStarttls: false, auth: ["PLAIN"], user: "mailer", password: "s3cret-pass" }, async (s) => {
      expect(await smtpSend(opts(s.port), env, DATA)).toEqual({ ok: false, code: "starttls_unavailable", permanent: true });
      expect(s.sessions[0]!.commands.some((c) => c.startsWith("AUTH"))).toBe(false);
    });
  });

  it("ends the session when the server sends commands ahead of the TLS handshake", async () => {
    await withServer({ mode: "starttls", auth: ["PLAIN"], user: "mailer", password: "s3cret-pass", injectAfterStarttls: "250 injected" }, async (s) => {
      expect(await smtpSend(opts(s.port), env, DATA)).toMatchObject({ ok: false, code: "protocol_error" });
      expect(s.sessions[0]!.credentials).toBeNull();
    });
  });

  it("maps 5xx to permanent codes and 4xx to temporary ones", async () => {
    await withServer({ mode: "starttls", auth: ["PLAIN"], user: "mailer", password: "wrong" }, async (s) => {
      expect(await smtpSend(opts(s.port), env, DATA)).toEqual({ ok: false, code: "auth_rejected", permanent: true, reply: 535 });
    });
    await withServer({ mode: "starttls", auth: ["PLAIN"], user: "mailer", password: "s3cret-pass", replies: { rcpt: "550 5.1.1 no such user" } }, async (s) => {
      expect(await smtpSend(opts(s.port), env, DATA)).toEqual({ ok: false, code: "recipient_rejected", permanent: true, reply: 550 });
    });
    // A server that will not relay for this account says nothing about the recipient: it must not count as a bounce.
    for (const rcpt of ["550 5.7.1 Unable to relay", "554 Relay access denied"]) {
      await withServer({ mode: "starttls", auth: ["PLAIN"], user: "mailer", password: "s3cret-pass", replies: { rcpt } }, async (s) => {
        expect(await smtpSend(opts(s.port), env, DATA)).toEqual({ ok: false, code: "relay_denied", permanent: true, reply: Number(rcpt.slice(0, 3)) });
      });
    }
    await withServer({ mode: "starttls", auth: ["PLAIN"], user: "mailer", password: "s3cret-pass", replies: { rcpt: "451 4.3.0 try later" } }, async (s) => {
      expect(await smtpSend(opts(s.port), env, DATA)).toEqual({ ok: false, code: "deferred", permanent: false, reply: 451 });
    });
    await withServer({ mode: "starttls", auth: ["PLAIN"], user: "mailer", password: "s3cret-pass", replies: { message: "554 5.7.1 rejected" } }, async (s) => {
      expect(await smtpSend(opts(s.port), env, DATA)).toEqual({ ok: false, code: "message_rejected", permanent: true, reply: 554 });
    });
    // The message went out and the reply was lost: its delivery is unknown, so it must not be sent again.
    await withServer({ mode: "starttls", auth: ["PLAIN"], user: "mailer", password: "s3cret-pass", dropAfterMessage: true }, async (s) => {
      expect(await smtpSend(opts(s.port), env, DATA)).toEqual({ ok: false, code: "uncertain", permanent: false });
      expect(s.sessions[0]!.data).not.toBeNull();
    });
    await withServer({ mode: "starttls", silent: true }, async (s) => {
      expect(await smtpSend(opts(s.port, { replyTimeoutMs: 300 }), env, DATA)).toEqual({ ok: false, code: "timeout", permanent: false });
    });
    expect(await smtpSend(opts(1, { lookup: async () => { throw new Error("nxdomain"); } }), env, DATA)).toEqual({ ok: false, code: "dns_failed", permanent: false });
  });

  it("refuses a private or loopback server unless a local relay is allowed, and plaintext anywhere but loopback", async () => {
    expect(await smtpSend(opts(25, { allowPrivate: false }), env, DATA)).toEqual({ ok: false, code: "private_host", permanent: true });
    expect(await smtpSend(opts(25, { allowPrivate: false, host: "10.0.0.5" }), env, DATA)).toEqual({ ok: false, code: "private_host", permanent: true });
    expect(await smtpSend(opts(25, { allowPrivate: false, host: "localhost" }), env, DATA)).toEqual({ ok: false, code: "private_host", permanent: true });
    const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    expect(await smtpSend(opts(25, { security: "none", lookup: publicLookup }), env, DATA)).toEqual({ ok: false, code: "plaintext_refused", permanent: true });
    expect(await smtpSend(opts(25, { security: "none", allowPrivate: false }), env, DATA)).toMatchObject({ ok: false, permanent: true });
    await withServer({ mode: "plain" }, async (s) => {
      expect(await smtpSend(opts(s.port, { security: "none", user: null, password: null }), env, DATA)).toEqual({ ok: true });
    });
  });

  it("goes on to the host's next address when one does not answer, never past a certificate that fails", async () => {
    // Nothing listens on ::1 at the fake server's port: it binds 127.0.0.1 only.
    const two = async () => [{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }];
    await withServer({ mode: "starttls", auth: ["PLAIN"], user: "mailer", password: "s3cret-pass" }, async (s) => {
      expect(await smtpSend(opts(s.port, { lookup: two }), env, DATA)).toEqual({ ok: true });
      expect(s.sessions).toHaveLength(1);
    });
    await withServer({ mode: "tls" }, async (s) => {
      const same = async () => [{ address: "127.0.0.1", family: 4 }, { address: "127.0.0.1", family: 4 }];
      expect(await smtpSend(opts(s.port, { security: "tls", host: "other.example.test", lookup: same }), env, DATA)).toMatchObject({ ok: false, code: "tls_failed" });
      expect(s.sessions.length).toBeLessThanOrEqual(1);
    });
    // One private answer among several still refuses the host.
    const mixed = async () => [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }];
    expect(await smtpSend(opts(25, { allowPrivate: false, lookup: mixed }), env, DATA)).toEqual({ ok: false, code: "private_host", permanent: true });
  });

  it("sends nothing after its total deadline, even when the DNS answer comes later", async () => {
    await withServer({ mode: "starttls", auth: ["PLAIN"], user: "mailer", password: "s3cret-pass" }, async (s) => {
      let answer!: () => void;
      const late = new Promise<void>((r) => { answer = r; });
      const slow = async () => { await late; return lookup(); };
      expect(await smtpSend(opts(s.port, { lookup: slow, totalTimeoutMs: 50 }), env, DATA)).toEqual({ ok: false, code: "timeout", permanent: false });
      answer();
      await Bun.sleep(300);
      expect(s.sessions).toEqual([]);
    });
  });

  it("doubles leading dots and ends DATA with a lone dot", () => {
    expect(dotStuff(".a\r\nb\r\n.c")).toBe("..a\r\nb\r\n..c\r\n.\r\n");
  });
});
