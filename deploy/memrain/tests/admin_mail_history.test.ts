/**
 * The Mail history choice of a Gmail account: a count of the older mail before
 * anything changes, then the history and how long this account's mail is kept
 * saved together.
 *
 * Value: protects=older mail loads only after its owner saw the count, with a fresh passkey, and is not deleted again
 * by a shorter keep time nobody mentioned; fails_when=the count writes, a start without the count, passkey or named
 * keep time goes through, another account or the shared setting changes, or a shorter history deletes or asks for a
 * count; why_new=only the command line could widen; seam=handleAdminConnectors with a recorded Gmail;
 * no_claim=the backfill itself (connectors_gmail_widen.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { gmailFetch, plainMessage, type GmailWorld, type RawMessage } from "./helpers/gmail-fake.ts";
import { GOOGLE_ACCESS_TOKEN } from "./helpers/google-calendar-fake.ts";
import { putPage } from "../src/core/pages.ts";
import { accountRef } from "../src/core/connectors/model.ts";
import { registerSource } from "../src/core/sources.ts";
import { addMember } from "../src/core/members.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { createAccount, getAccount, setAccountConfig, setAccountEnabled, storeCredential } from "../src/core/connectors/accounts.ts";
import { ProviderRegistry } from "../src/core/connectors/providers.ts";
import { readCursor, writeCursor } from "../src/core/connectors/sync-store.ts";
import { GOOGLE_GMAIL_READONLY, googleProvider } from "../src/core/connectors/google/provider.ts";
import { GMAIL_STREAM, parseGmailCursor } from "../src/core/connectors/google/gmail.ts";
import { _resetLimitersForTesting } from "../src/core/connectors/limiter.ts";
import { handleAdminConnectors } from "../src/http/admin-connectors.ts";
import { RateLimiter } from "../src/mcp/rate_limit.ts";
import type { Storage } from "../src/core/storage.ts";

setDefaultTimeout(60_000);
const kek = kekFromBytes(randomBytes(32));
const DAY = 86_400_000;
const NOW = Date.now();
const ENV: NodeJS.ProcessEnv = {
  MEMRAIN_CONNECTORS_ENABLED: "1",
  MEMRAIN_GOOGLE_OAUTH_CLIENT_ID: "env-client.apps.googleusercontent.com",
  MEMRAIN_GOOGLE_OAUTH_CLIENT_SECRET: "env-client-secret-value",
};
const mail = (tid: string, ageDays: number): RawMessage => plainMessage(`${tid}m`, tid, NOW - ageDays * DAY,
  { From: "Peer Example <peer@example.net>", To: "owner@example.test", Subject: tid, "Message-ID": `<${tid}@example.net>` }, "Body.");

beforeEach(() => _resetLimitersForTesting());
afterEach(() => _resetLimitersForTesting());

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`admin mail history (${name})`, () => {
  async function account(storage: Storage, services = ["gmail"], floorMs: number | null = Date.now() - 90 * DAY): Promise<string> {
    const e = storage.engine();
    const source = services[0]!;
    await registerSource(e, { id: source, kind: source === "gmail" ? "mailbox" : "calendar", pathPrefix: `${source}/` });
    const a = await createAccount(e, { sourceId: source, provider: "google", services, principalRef: "admin:operator", accountLabel: `${source}@example.test` });
    await storeCredential(e, kek, a, { access_token: GOOGLE_ACCESS_TOKEN, refresh_token: "1//test-refresh" }, {
      scopes: ["email", GOOGLE_GMAIL_READONLY, "openid"], expiresAt: new Date(Date.now() + 3_000_000),
    });
    await setAccountEnabled(e, a.id, true);
    await writeCursor(e, a.id, GMAIL_STREAM, JSON.stringify({ v: 1, historyId: "120020", historyPage: null, pending: null, floorMs, walk: null }), new Date());
    return a.id;
  }
  function client(storage: Storage, id: string, w: GmailWorld, env: NodeJS.ProcessEnv = {}, countLimiter?: RateLimiter) {
    const providers = new ProviderRegistry();
    providers.register(googleProvider());
    return async (method: string, path = "", body?: unknown, fresh = true) => {
      const req = new Request(`https://brain.example.test/admin/api/connectors/accounts/${id}/history${path}`, {
        method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });
      const res = await handleAdminConnectors(req, new URL(req.url), {
        storage, adminSessionId: () => "s", status: () => ({ enabled: true, reason: null, kekId: kek.id }) as never, kek: () => kek,
        providers, fetch: gmailFetch(w), env: { ...ENV, ...env }, sessionFresh: async () => fresh,
        ...(countLimiter ? { countLimiter } : {}),
      });
      return { status: res!.status, body: await res!.json() as Record<string, unknown> };
    };
  }
  /** A conversation a sync stored: its page and its item. */
  async function stored(storage: Storage, id: string, tid: string, ageDays: number): Promise<void> {
    const truth = { origin: "connector", account: accountRef("gmail@example.test", "google"), kind: "mail", last_activity_at: new Date(NOW - ageDays * DAY).toISOString() };
    await putPage(storage, { slug: `gmail/${tid}`, type: "note", allowAdHocType: true, title: tid, markdown_body: "Body.", compiled_truth: truth, written_by: "connector:google", source_id: "gmail" });
    await storage.engine().query(`INSERT INTO connector_items (account_id, external_id, page_slug, first_seen_at, last_seen_at) VALUES ($1, $2, $3, now(), now())`, [id, tid, `gmail/${tid}`]);
  }
  const world = (messages: RawMessage[]): GmailWorld => ({ messages, profile: "profile", history: () => "historyEmpty", calls: [] });
  const config = async (s: Storage, id: string) => {
    const c = (await getAccount(s.engine(), id))!.config;
    return { days: c.gmail_history_days, keep: c.gmail_retention_days };
  };

  it("counts the older mail and changes nothing, then saves the history and the keep time together", async () => {
    const db = await open();
    try {
      const id = await account(db.storage);
      await stored(db.storage, id, "recent", 10);
      const call = client(db.storage, id, world([mail("recent", 10), mail("a", 200), mail("b", 300), mail("older", 500)]));
      expect((await call("GET")).body).toMatchObject({ days: 90, keep_days: 180, loading: false, fixed: false, choices: [90, 365, 1095, 3650] });

      const look = await call("POST", "/preview", { days: 365 });
      expect(look).toMatchObject({ status: 200, body: { done: true, threads: 2, new_threads: 2, truncated: false, days_at_limits: 1 } });
      expect(await config(db.storage, id)).toEqual({ days: undefined, keep: undefined });

      const revision = look.body.revision;
      expect(await call("POST", "", { days: 365 })).toMatchObject({ status: 400 });
      expect(await call("POST", "", { days: 365, revision, keep_days: 365 }, false)).toEqual({ status: 403, body: { error: "reauth_required" } });
      expect(await call("POST", "", { days: 1095, revision, keep_days: 1095 })).toEqual({ status: 409, body: { error: "account_changed" } });
      expect(await call("POST", "", { days: 365, revision })).toEqual({ status: 409, body: { error: "keep_too_short", keep_days: 180 } });
      expect(await config(db.storage, id)).toEqual({ days: undefined, keep: undefined });

      expect(await call("POST", "", { days: 365, revision, keep_days: 365 })).toEqual({ status: 200, body: { ok: true, days: 365, keep_days: 365 } });
      expect(await config(db.storage, id)).toEqual({ days: 365, keep: 365 });
      expect((await call("GET")).body).toMatchObject({ days: 365, keep_days: 365, loading: true });

      // A count made before someone else's longer choice never shortens it.
      expect(await call("POST", "", { days: 90, revision })).toEqual({ status: 409, body: { error: "account_changed" } });
      // Back to a shorter history: no count, no passkey, and what is stored keeps its time.
      expect(await call("POST", "", { days: 90 }, false)).toEqual({ status: 200, body: { ok: true, days: 90, keep_days: 365 } });
      expect(await config(db.storage, id)).toEqual({ days: 90, keep: 365 });
    } finally { await db.close(); }
  });

  // Value: protects=an account's provider quota; fails_when=asking for one length after another lists years of mail
  // each time without an end.
  it("limits how often the mail is counted anew", async () => {
    const db = await open();
    try {
      const id = await account(db.storage);
      const w = world([mail("a", 200)]);
      const call = client(db.storage, id, w, {}, new RateLimiter({ capacity: 1, refillPerSecond: 0.001, ttlMs: 60_000 }));
      expect((await call("POST", "/preview", { days: 365 })).status).toBe(200);
      const asked = w.calls.length;
      expect(await call("POST", "/preview", { days: 1095 })).toEqual({ status: 429, body: { error: "rate_limited" } });
      expect(w.calls.length).toBe(asked);
    } finally { await db.close(); }
  });

  it("leaves a keep time that is long enough alone", async () => {
    const db = await open();
    try {
      const id = await account(db.storage);
      await setAccountConfig(db.storage.engine(), id, { gmail_retention_days: 0 });
      const call = client(db.storage, id, world([mail("a", 200)]));
      const { revision } = (await call("POST", "/preview", { days: 365 })).body;
      expect(await call("POST", "", { days: 365, revision })).toEqual({ status: 200, body: { ok: true, days: 365, keep_days: null } });
      expect(await config(db.storage, id)).toEqual({ days: 365, keep: 0 });
    } finally { await db.close(); }
  });

  it("counts mail deleted by age again and has the next sync list it, although the account once read past it", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await account(db.storage, ["gmail"], Date.now() - 455 * DAY);
      const call = client(db.storage, id, world([mail("recent", 10), mail("a", 200), mail("b", 300)]));
      await stored(db.storage, id, "recent", 10);
      await stored(db.storage, id, "a", 200);
      // What the age clean-up leaves: the item, without its page.
      await e.query(`UPDATE pages SET deleted_at = now() WHERE slug = 'gmail/a'`);
      const look = await call("POST", "/preview", { days: 365 });
      expect(look.body).toMatchObject({ threads: 2, new_threads: 2 });
      expect((await call("POST", "", { days: 365, revision: look.body.revision, keep_days: 365 })).status).toBe(200);
      const cursor = parseGmailCursor(await readCursor(e, id, GMAIL_STREAM))!;
      expect(cursor.coveredLowMs!).toBeGreaterThan(Date.now() - 180 * DAY - 60_000);
      expect((await call("GET")).body).toMatchObject({ days: 365, loading: true });
    } finally { await db.close(); }
  });

  it("says a first listing is still loading and prices its own daily limit", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await account(db.storage);
      const at = Date.now() - 20 * DAY;
      const walk = { lowMs: Date.now() - 90 * DAY, queryFloorMs: Date.now(), resumeFloorMs: at, pageToken: "p" };
      await writeCursor(e, id, GMAIL_STREAM, JSON.stringify({ v: 1, historyId: "1", historyPage: null, pending: null, floorMs: walk.lowMs, walk }), new Date());
      await setAccountConfig(e, id, { backfill_started: { [GMAIL_STREAM]: new Date().toISOString() } });
      const call = client(db.storage, id, world([mail("a", 200), mail("b", 300)]), { MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY: "1" });
      expect((await call("GET")).body).toMatchObject({ loading: true, reached: new Date(at).toISOString() });
      expect((await call("POST", "/preview", { days: 365 })).body).toMatchObject({ threads: 2, days_at_limits: 2 });
    } finally { await db.close(); }
  });

  it("gives no way to start from a count that was cut off", async () => {
    const db = await open();
    try {
      const id = await account(db.storage);
      const w = world([]);
      let page = 0;
      w.list = () => ({ status: 200, body: { messages: [{ id: `m${page}`, threadId: `t${page}` }], nextPageToken: String(++page) } });
      const { countOlderMail } = await import("../src/core/connectors/google/gmail-widen.ts");
      const account_ = (await getAccount(db.storage.engine(), id))!;
      const fake = { get: async () => ({ class: "ok", status: 200, body: (w.list!(new URLSearchParams()) as { body: unknown }).body, next: null, error: null }) } as never;
      expect(await countOlderMail(db.storage.engine(), fake, account_, 365, { env: ENV, now: Date.now() })).toMatchObject({ truncated: true, threads: 200 });
      const stop = new AbortController();
      await expect(countOlderMail(db.storage.engine(), fake, account_, 365, { env: ENV, now: Date.now() }, { signal: stop.signal, onPage: () => stop.abort() })).rejects.toThrow();
    } finally { await db.close(); }
  });

  it("refuses other lengths, a member's account and one whose start is unknown", async () => {
    const db = await open();
    try {
      const w = world([]);
      const id = await account(db.storage);
      const call = client(db.storage, id, w);
      expect((await call("POST", "", { days: 400 })).body.error).toBe("invalid_days");
      expect((await call("POST", "/preview", { days: 90 })).body.error).toBe("not_longer");
      await writeCursor(db.storage.engine(), id, GMAIL_STREAM, JSON.stringify({ v: 1, historyId: "1", historyPage: null, pending: null, floorMs: null, walk: null }), new Date());
      expect((await call("POST", "/preview", { days: 365 })).body.error).toBe("history_fixed");
      await addMember(db.storage.engine(), "bea", {}, { actor: "ops", via: "cli" });
      await db.storage.engine().query(`UPDATE connector_accounts SET member_id = 'bea' WHERE id = $1`, [id]);
      expect(await call("POST", "/preview", { days: 365 })).toMatchObject({ status: 409, body: { error: "member_source" } });
      expect(w.calls.filter((c) => c.url.pathname.includes("/messages"))).toEqual([]);
    } finally { await db.close(); }
  });
});
