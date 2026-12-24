/**
 * Email delivery end to end on a real store: migration 252 up and down, the
 * SMTP password sealed for one server (never in a response, a log line or
 * the clear), a digest sent through the fake SMTP server, the signed
 * List-Unsubscribe link (GET changes nothing, POST pauses through the
 * destination store's hook, a tampered or other-address token does
 * nothing, a KEK rotation keeps links working), and the bounce counter that
 * pauses a destination on its third refusal and opens `email_bouncing`.
 * Value: protects=the password stays sealed and bound to its server, an unsubscribe link acts only on POST for
 * its own address, a bouncing address stops after 3; fails_when=a GET unsubscribes, a forged token pauses, the
 * password leaks or a 4th bounce is needed; why_new=a new channel; seam=fake SMTP server, injected pause hook
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { rotateKek } from "../src/core/connectors/vault-rotate.ts";
import { openSmtpPassword, saveSmtpPassword, smtpPasswordState } from "../src/core/email/secrets.ts";
import {
  BOUNCE_LIMIT, clearEmailBounces, emailTransportConfigured, emailUnsubscribeUrl, provideEmailDestinationPause, recordEmailOutcome, sendDigestEmail,
  type EmailPauseReason, type RecipientCheck,
} from "../src/core/email/index.ts";
import { currentProblems, syncNotifications } from "../src/core/notifications/store.ts";
import { handleEmailUnsubscribe } from "../src/http/email-unsubscribe.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import { __resetEmailTestCooldown } from "../src/http/admin-email.ts";
import { makeSmtpCerts, removeCerts, startFakeSmtp, type TestCerts } from "./helpers/smtp-fake.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const ORIGIN = "https://brain.example.test";
const PASSWORD = "Pa55-word-only-in-tests";
const KEY = randomBytes(32);
const HOST = "smtp.example.test";
const baseEnv = (): NodeJS.ProcessEnv => ({
  MEMRAIN_CONNECTOR_KEK: KEY.toString("base64"), MEMRAIN_PUBLIC_URL: ORIGIN, MEMRAIN_SMTP_HOST: HOST, MEMRAIN_SMTP_USER: "mailer",
  MEMRAIN_SMTP_FROM: "Memrain digest <digest@example.com>", MEMRAIN_SMTP_ALLOW_PRIVATE: "1",
});

/** Run with these variables in process.env (the routes read it), put back afterwards. */
async function withEnv<T>(vars: NodeJS.ProcessEnv, fn: () => Promise<T>): Promise<T> {
  const saved = new Map(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** A destination store with one email destination per id. */
function fakeStore(addresses: Record<number, string>) {
  const calls: Array<{ id: number; reason: EmailPauseReason }> = [];
  provideEmailDestinationPause(async (_e: Engine, id: number, reason: EmailPauseReason, matches: RecipientCheck | null) => {
    const address = addresses[id];
    if (address === undefined || (matches !== null && !matches(address))) return false;
    calls.push({ id, reason });
    return true;
  });
  return calls;
}

/** A real owner email destination row with this id (email_bounces references it). */
async function destinationRow(e: Engine, id: number, address: string): Promise<void> {
  await e.query(`INSERT INTO digest_destinations (id, recipient, type, email) VALUES ($1, 'operator', 'email', $2)`, [id, address]);
}

let certs: TestCerts;
beforeAll(() => {
  certs = makeSmtpCerts(HOST);
});
afterAll(() => {
  removeCerts(certs);
  provideEmailDestinationPause(null);
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`email delivery (${name})`, () => {
  it("migration 252: the tables and the kind come and go with up and down", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      const tables = async () => (await e.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name IN ('email_transport', 'email_bounces')`)).rows[0]!.n;
      expect(await tables()).toBe(2);
      await destinationRow(e, 5, "five@example.org");
      await e.query(`INSERT INTO email_bounces (destination_id, consecutive, paused_at) VALUES (5, 3, now())`);
      await syncNotifications(e, { env: baseEnv() });
      expect((await e.query(`SELECT kind FROM notifications WHERE kind = 'email_bouncing'`)).rows).toHaveLength(1);
      await expect(e.query(`INSERT INTO email_transport (id) VALUES (2)`)).rejects.toThrow();
      await revertLaterThan(e, 252);
      await revertMigration(e, 252);
      expect(await tables()).toBe(0);
      expect((await e.query(`SELECT kind FROM notifications WHERE kind = 'email_bouncing'`)).rows).toHaveLength(0);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(252));
      expect(await tables()).toBe(2);
    } finally {
      await db.close();
    }
  });

  it("seals the password for one server and user, and never returns it", async () => {
    const db = await open();
    const e = db.storage.engine();
    const env = baseEnv();
    try {
      await saveSmtpPassword(e, PASSWORD, HOST, "mailer", env);
      const raw = JSON.stringify((await e.query(`SELECT * FROM email_transport`)).rows);
      expect(raw.includes(PASSWORD)).toBe(false);
      expect(await openSmtpPassword(e, HOST, "mailer", env)).toBe(PASSWORD);
      expect(await openSmtpPassword(e, "smtp.attacker.example", "mailer", env)).toEqual({ code: "password_for_other_server" });
      expect(await openSmtpPassword(e, HOST, "someone", env)).toEqual({ code: "password_for_other_server" });
      expect(await smtpPasswordState(e, "smtp.attacker.example", "mailer")).toMatchObject({ set: true, stale: true });
      // The row's host is part of the AAD: moving it by hand does not open the password elsewhere.
      await e.query(`UPDATE email_transport SET password_host = 'smtp.attacker.example'`);
      expect(await openSmtpPassword(e, "smtp.attacker.example", "mailer", env)).toEqual({ code: "vault_unreadable" });

      await withEnv(env, async () => {
        const call = (path: string, method: string, body: unknown, fresh: boolean) => {
          const r = new Request(`${ORIGIN}/admin/api/email${path}`, { method, headers: { origin: ORIGIN }, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });
          return handleAdminApi(r, new URL(r.url), { storage: db.storage, publicUrl: ORIGIN, requireAdmin: () => true, sessionCooldown: () => null, sessionFresh: async () => fresh });
        };
        expect((await call("/password", "POST", { password: "other" }, false))?.status).toBe(403);
        const saved = await call("/password", "POST", { password: PASSWORD }, true);
        expect(saved?.status).toBe(200);
        const savedText = await saved!.text();
        const view = await call("", "GET", null, false);
        const viewText = await view!.text();
        expect(view?.status).toBe(200);
        for (const text of [savedText, viewText]) expect(text.includes(PASSWORD)).toBe(false);
        expect(JSON.parse(viewText)).toMatchObject({ ready: true, password: { set: true, stale: false }, unsubscribe_links: true });
      });
    } finally {
      await db.close();
    }
  });

  it("sends a digest through SMTP with the password, and logs nothing of it", async () => {
    const db = await open();
    const e = db.storage.engine();
    const env = baseEnv();
    const server = await startFakeSmtp({ certs, mode: "starttls", auth: ["PLAIN"], user: "mailer", password: PASSWORD });
    const logged: string[] = [];
    const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
    for (const k of ["log", "error", "warn", "info"] as const) console[k] = (...a: unknown[]) => logged.push(a.map(String).join(" "));
    try {
      expect(emailTransportConfigured(env)).toBe(true);
      expect(emailTransportConfigured({ ...env, MEMRAIN_SMTP_FROM: "" })).toBe(false);
      await saveSmtpPassword(e, PASSWORD, HOST, "mailer", env);
      const smtp = { lookup: async () => [{ address: "127.0.0.1", family: 4 }], ca: certs.ca };
      const unsubscribeUrl = (await emailUnsubscribeUrl(e, 7, "ann@example.org", env))!;
      const mail = { to: "ann@example.org", subject: "Your morning digest", text: "Two things wait.", html: "<p>Two things wait.</p>", unsubscribeUrl };
      expect(await sendDigestEmail(e, mail, { env: { ...env, MEMRAIN_SMTP_PORT: String(server.port) }, smtp })).toEqual({ ok: true });
      const sess = server.sessions[0]!;
      expect(sess.credentials).toEqual({ user: "mailer", password: PASSWORD });
      expect(sess.data).toContain(`List-Unsubscribe: <${unsubscribeUrl}>`);
      expect(sess.data).toContain("From: \"Memrain digest\" <digest@example.com>");
      // A header injection is refused before any connection.
      expect(await sendDigestEmail(e, { ...mail, subject: "x\r\nBcc: eve@example.net" }, { env, smtp })).toEqual({ ok: false, code: "bad_header", permanent: true });
      // Another server named in the settings gets no password.
      expect(await sendDigestEmail(e, mail, { env: { ...env, MEMRAIN_SMTP_HOST: "smtp.other.example" }, smtp }))
        .toEqual({ ok: false, code: "password_for_other_server", permanent: false });
      expect(server.sessions).toHaveLength(1);
    } finally {
      Object.assign(console, orig);
      await server.close();
      await db.close();
    }
    expect(logged.some((l) => l.includes(PASSWORD))).toBe(false);
  });

  it("unsubscribes only on POST, only for the link's own address, and keeps links working across a key rotation", async () => {
    const db = await open();
    const e = db.storage.engine();
    const env = baseEnv();
    const calls = fakeStore({ 7: "ann@example.org", 8: "bob@example.org" });
    try {
      await withEnv(env, async () => {
        const url = (await emailUnsubscribeUrl(e, 7, "Ann@Example.org", env))!;
        expect(url.startsWith(`${ORIGIN}/email/unsubscribe/v1.7.`)).toBe(true);
        const hit = (u: string, method: string) => {
          const r = new Request(u, { method, ...(method === "POST" ? { body: "List-Unsubscribe=One-Click", headers: { "content-type": "application/x-www-form-urlencoded" } } : {}) });
          return handleEmailUnsubscribe(r, new URL(r.url), e);
        };
        const get = await hit(url, "GET");
        expect(get?.status).toBe(200);
        expect(await get!.text()).toContain("<form method=\"post\">");
        expect(calls).toEqual([]);

        // Another destination's id with this mac, a changed mac, and junk do nothing.
        const token = url.slice(url.lastIndexOf("/") + 1);
        const mac = token.split(".")[2]!;
        const flipped = `${mac[0] === "A" ? "B" : "A"}${mac.slice(1)}`;
        for (const bad of [`${ORIGIN}/email/unsubscribe/v1.8.${mac}`, `${ORIGIN}/email/unsubscribe/v1.7.${flipped}`, `${ORIGIN}/email/unsubscribe/v2.7.${mac}`, `${ORIGIN}/email/unsubscribe/x`]) {
          expect((await hit(bad, "POST"))?.status).toBe(404);
        }
        expect(calls).toEqual([]);

        const post = await hit(url, "POST");
        expect(post?.status).toBe(200);
        expect(await post!.text()).toContain("You are unsubscribed");
        expect(calls).toEqual([{ id: 7, reason: "unsubscribed" }]);

        // The destination now sends to another address: the old link no longer acts on it.
        fakeStore({ 7: "ann.new@example.org" });
        expect((await hit(url, "POST"))?.status).toBe(404);

        // A rotation reseals the key; the link made before it still works under the new key.
        const next = randomBytes(32);
        const result = await rotateKek(e, kekFromBytes(KEY), kekFromBytes(next));
        expect(result.emailSecrets).toBe(1);
        const after = fakeStore({ 7: "ann@example.org" });
        await withEnv({ MEMRAIN_CONNECTOR_KEK: next.toString("base64") }, async () => {
          expect((await hit(url, "POST"))?.status).toBe(200);
        });
        expect(after).toEqual([{ id: 7, reason: "unsubscribed" }]);

        // Without a store to pause through, nothing is claimed.
        provideEmailDestinationPause(null);
        expect((await hit(url, "POST"))?.status).toBe(503);
      });
    } finally {
      provideEmailDestinationPause(null);
      await db.close();
    }
  });

  it("pauses a destination on its third recipient refusal in a row and opens email_bouncing", async () => {
    const db = await open();
    const e = db.storage.engine();
    const calls = fakeStore({ 9: "gone@example.org" });
    try {
      await destinationRow(e, 9, "gone@example.org");
      const refused = { ok: false as const, code: "recipient_rejected", permanent: true };
      expect(await recordEmailOutcome(e, 9, refused)).toEqual({ paused: false });
      expect(await recordEmailOutcome(e, 9, refused)).toEqual({ paused: false });
      // A delivery that gets through starts the count again; a login or temporary failure does not count.
      expect(await recordEmailOutcome(e, 9, { ok: true })).toEqual({ paused: false });
      for (let i = 1; i < BOUNCE_LIMIT; i++) expect(await recordEmailOutcome(e, 9, refused)).toEqual({ paused: false });
      expect(await recordEmailOutcome(e, 9, { ok: false, code: "auth_rejected", permanent: true })).toEqual({ paused: false });
      expect(await recordEmailOutcome(e, 9, { ok: false, code: "deferred", permanent: false })).toEqual({ paused: false });
      expect(calls).toEqual([]);
      expect(await recordEmailOutcome(e, 9, refused)).toEqual({ paused: true });
      expect(calls).toEqual([{ id: 9, reason: "bouncing" }]);
      // A fourth refusal is not a new pause, but it asks the store again: the first request may have failed.
      expect(await recordEmailOutcome(e, 9, refused)).toEqual({ paused: false });
      expect(calls).toHaveLength(2);
      // Nor when it lands in the same millisecond as the third.
      await clearEmailBounces(e, 9);
      const at = new Date("2026-12-21T06:00:00.000Z");
      const same: boolean[] = [];
      for (let i = 0; i <= BOUNCE_LIMIT; i++) same.push((await recordEmailOutcome(e, 9, refused, at)).paused);
      expect(same).toEqual([false, false, true, false]);
      expect((await currentProblems(e)).filter((p) => p.kind === "email_bouncing")).toEqual([{ kind: "email_bouncing", ref: "9", source_id: "default" }]);
      await clearEmailBounces(e, 9);
      expect((await currentProblems(e)).filter((p) => p.kind === "email_bouncing")).toEqual([]);
      // Removing the destination removes its count too.
      for (let i = 0; i < BOUNCE_LIMIT; i++) await recordEmailOutcome(e, 9, refused);
      expect((await currentProblems(e)).filter((p) => p.kind === "email_bouncing")).toHaveLength(1);
      await e.query(`DELETE FROM digest_destinations WHERE id = 9`);
      expect((await currentProblems(e)).filter((p) => p.kind === "email_bouncing")).toEqual([]);
    } finally {
      provideEmailDestinationPause(null);
      await db.close();
    }
  });

  it("sends the admin's test email to the owner's address only, once a minute", async () => {
    const db = await open();
    const e = db.storage.engine();
    __resetEmailTestCooldown();
    try {
      await withEnv({ ...baseEnv(), MEMRAIN_SMTP_HOST: "" }, async () => {
        const call = (body: unknown) => {
          const r = new Request(`${ORIGIN}/admin/api/email/test`, { method: "POST", headers: { origin: ORIGIN }, body: JSON.stringify(body) });
          return handleAdminApi(r, new URL(r.url), { storage: db.storage, publicUrl: ORIGIN, requireAdmin: () => true, sessionCooldown: () => null, sessionFresh: async () => false });
        };
        expect((await call({}))?.status).toBe(400);
        expect((await call({ to: "not an address" }))?.status).toBe(400);
        const res = await call({ to: "owner@example.org" });
        expect(res?.status).toBe(502);
        expect(await res!.json()).toMatchObject({ error: "not_configured" });
        expect((await call({ to: "owner@example.org" }))?.status).toBe(429);
      });
    } finally {
      await db.close();
    }
  });
});
