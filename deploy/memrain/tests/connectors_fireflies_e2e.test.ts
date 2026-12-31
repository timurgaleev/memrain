/**
 * Fireflies end to end, on both engines, against recorded GraphQL answers: an
 * API key saved through the vault connects a disabled account; the first run
 * backfills transcripts as untrusted meeting pages with speaker turns, the
 * summary when there is one, and links to people the brain knows; a later
 * run fetches only what changed; a transcript the provider no longer has is
 * soft-deleted after a probe confirms it, if the key's owner organized the
 * meeting, and is the owner's to decide about if somebody else did; a refused key parks the account as needs_reconnect with its cursor
 * kept. No request leaves the process.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { collect } from "./helpers/collections.ts";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { plainRefTwin } from "./helpers/ref-twin.ts";
import { ff, FIREFLIES_KEY, firefliesFetch, type FirefliesRequest, type FirefliesWorld } from "./helpers/fireflies-recorded.ts";
import type { Recorded } from "./github-recorded.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { purgeDeletedPages } from "../src/core/pages-purge.ts";
import { readExternalTrust } from "../src/core/trust-frame.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { getAccount, readCredential, setAccountEnabled, type ConnectorAccount } from "../src/core/connectors/accounts.ts";
import type { ApiKeyConnectError} from "../src/core/connectors/api-key-connect.ts";
import { connectApiKey } from "../src/core/connectors/api-key-connect.ts";
import { disconnectAccount } from "../src/core/connectors/oauth-connect.ts";
import { ProviderRegistry } from "../src/core/connectors/providers.ts";
import { BACKFILL_DAYS, firefliesProvider, OLDER_FETCHES_PER_DAY, parseTranscriptsCursor, STREAM_RECONCILE, STREAM_TRANSCRIPTS } from "../src/core/connectors/fireflies.ts";
import { connectorRuntime } from "../src/core/connectors/runtime.ts";
import { runConnectorSync, type SyncRunResult } from "../src/core/connectors/sync-engine.ts";
import { olderStream, parseOlderCursor } from "../src/core/connectors/older.ts";
import { readCursor, writeCursor } from "../src/core/connectors/sync-store.ts";
import { _resetLimitersForTesting } from "../src/core/connectors/limiter.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";
import { deterministicEmbed } from "./det-embed.ts";

// Whole syncs with hundreds of requests: a slow runner needs more than bun's 5 seconds for one.
setDefaultTimeout(20_000);

const kek = kekFromBytes(randomBytes(32));
const SOURCE = "meet";
const T0 = Date.parse("2025-11-17T12:00:00.000Z");
const HOUR = 3_600_000;
const ENV: NodeJS.ProcessEnv = { MEMRAIN_CONNECTORS_ENABLED: "1", MEMRAIN_DAILY_BUDGET_USD: "5" };

function providers(): ProviderRegistry {
  const r = new ProviderRegistry();
  r.registerApiKey(firefliesProvider());
  return r;
}

const count = async (e: Engine, sql: string, params: unknown[] = []) =>
  Number((await e.query<{ n: number }>(sql, params)).rows[0]!.n);

async function rowsContaining(e: Engine, needle: string): Promise<string[]> {
  const tables = (await e.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename")).rows;
  const hits: string[] = [];
  for (const { tablename } of tables) {
    if ((await count(e, `SELECT count(*)::int AS n FROM "${tablename}" t WHERE to_jsonb(t)::text LIKE $1`, [`%${needle}%`])) > 0) hits.push(tablename);
  }
  return hits;
}

const listed = (id: string, over: Record<string, unknown> = {}) => ({
  id, title: `Meeting ${id}`, date: T0 - 5 * HOUR, duration: 10, organizer_email: "owner@example.com",
  participants: ["owner@example.com"], meeting_info: { summary_status: "processed" }, ...over,
});

const transcript = (id: string, sentences: Array<{ speaker_name: string; text: string; start_time?: number }>, over: Record<string, unknown> = {}): Recorded => ({
  status: 200,
  headers: { "content-type": "application/json" },
  body: { data: { transcript: {
    ...listed(id), dateString: new Date(T0 - 5 * HOUR).toISOString(), meeting_attendees: [], speakers: [],
    sentences: sentences.map((s, index) => ({ index, raw_text: s.text, start_time: index, ...s })), summary: { overview: "Notes were taken." }, ...over,
  } } },
});

const listing = (items: unknown[]): Recorded => ({ status: 200, headers: { "content-type": "application/json" }, body: { data: { transcripts: items } } });

beforeEach(() => _resetLimitersForTesting());
afterEach(() => _resetLimitersForTesting());

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`Fireflies connector (${name})`, () => {
  let db: Awaited<ReturnType<typeof open>>;
  let e: Engine;
  beforeEach(async () => {
    db = await open();
    e = db.storage.engine();
    await registerSource(e, { id: SOURCE, kind: "meeting", pathPrefix: "meeting/" });
    await collect(e, "calls", [SOURCE], { visibility: "restricted" });
  });
  afterEach(async () => { await db.close(); });

  async function connect(fetch: FetchFn): Promise<ConnectorAccount> {
    const { account } = await connectApiKey({ engine: e, kek, providers: providers(), fetch, env: ENV },
      { provider: "fireflies", sourceId: SOURCE, apiKey: FIREFLIES_KEY, principalRef: "admin:operator" });
    await setAccountEnabled(e, account.id, true);
    return (await getAccount(e, account.id))!;
  }

  async function sync(storage: Storage, accountId: string, fetch: FetchFn, at: number, maxPartBytes?: number): Promise<SyncRunResult> {
    const runtime = connectorRuntime(storage, {
      kek, providers: providers(), fetch, env: ENV, now: () => at, sleep: async () => {},
      embedFn: async (t: string) => deterministicEmbed(t), ...(maxPartBytes ? { maxPartBytes } : {}),
    });
    const account = (await runtime.loadAccount(accountId))!;
    return runConnectorSync(storage, account, runtime.depsFor(account));
  }

  const ops = (requests: FirefliesRequest[]) => requests.map(r => r.operation === "FirefliesTranscript" || r.operation === "FirefliesTranscriptExists"
    ? `${r.operation}:${String(r.variables.id)}` : r.operation);

  const pageOf = async (externalId: string, accountId: string) => (await e.query<{ page_slug: string | null }>(
    `SELECT page_slug FROM connector_items WHERE account_id = $1 AND external_id = $2`, [accountId, externalId])).rows[0]?.page_slug ?? null;

  it("keeps a transcript's own link, and fills in older ones from a listing of links alone", async () => {
    const at = (id: string) => `https://app.fireflies.ai/view/${id}`;
    const said = [{ speaker_name: "Owner Example", text: "Hello there." }];
    const world: FirefliesWorld = {
      user: () => "user", list: (v) => listing(Number(v.skip ?? 0) > 0 ? [] : [listed("m1"), listed("m2")]), ids: () => listing([{ id: "m1" }, { id: "m2" }]),
      transcript: (id) => transcript(id, said, { transcript_url: id === "m1" ? at(id) : "https://files.example.test/m2" }), exists: (id) => transcript(id, said),
    };
    const { fetch, requests } = firefliesFetch(world);
    const account = await connect(fetch);
    const links = async () => (await e.query<{ url: string | null }>(`SELECT source_url AS url FROM connector_items ORDER BY external_id`)).rows.map(r => r.url);
    expect((await sync(db.storage, account.id, fetch, T0)).status).toBe("success");
    expect(await links()).toEqual([at("m1"), ""]);
    expect(ops(requests)).not.toContain("FirefliesTranscriptLinks");

    // Stored before links were kept, with nothing new to read; m2 is not in the listing any more.
    world.list = () => listing([]);
    await e.query(`UPDATE connector_items SET source_url = NULL`);
    const pages = async () => (await e.query(`SELECT p.slug, p.updated_at::text AS at, (SELECT count(*)::int FROM page_versions v WHERE v.slug = p.slug) AS versions FROM pages p ORDER BY p.slug`)).rows;
    const before = await pages();
    requests.length = 0;
    world.links = () => ({ status: 429, headers: { "content-type": "application/json", "retry-after": "3600" }, body: {} });
    expect((await sync(db.storage, account.id, fetch, T0 + 6 * HOUR)).status).toBe("nothing_new");
    expect(await links()).toEqual([null, null]);
    _resetLimitersForTesting();
    // A full first page: the run stops there and the next one goes on behind it.
    world.links = (v) => listing(Number(v.skip) === 0 ? Array.from({ length: 50 }, (_, i) => ({ id: `other${i}`, transcript_url: at(`other${i}`) })) : [{ id: "m1", transcript_url: at("m1") }]);
    await sync(db.storage, account.id, fetch, T0 + 12 * HOUR);
    expect(await links()).toEqual([null, null]);
    await sync(db.storage, account.id, fetch, T0 + 18 * HOUR);
    expect(await links()).toEqual([at("m1"), ""]);
    await sync(db.storage, account.id, fetch, T0 + 24 * HOUR);
    expect(requests.filter(r => r.operation === "FirefliesTranscriptLinks").map(r => r.variables.skip)).toEqual([0, 0, 50]);
    expect(ops(requests).filter(o => o.startsWith("FirefliesTranscript:"))).toEqual([]);
    expect(await pages()).toEqual(before);
  });

  it("connects with an API key: the key is verified, sealed, and the account starts disabled", async () => {
    const fake = firefliesFetch({ user: () => "user" });
    const { account, reconnected } = await connectApiKey({ engine: e, kek, providers: providers(), fetch: fake.fetch, env: ENV },
      { provider: "fireflies", sourceId: SOURCE, apiKey: FIREFLIES_KEY, principalRef: "admin:operator" });
    expect(reconnected).toBe(false);
    expect(account).toMatchObject({ provider: "fireflies", account_label: "owner@example.com", enabled: false, status: "active", services: ["fireflies"] });
    expect((await readCredential(e, kek, account.id))?.tokens.access_token).toBe(FIREFLIES_KEY);
    expect(await rowsContaining(e, FIREFLIES_KEY)).toEqual([]);
    expect(ops(fake.requests)).toEqual(["FirefliesUser"]);
    expect(account.config).toMatchObject({ provider_user_id: "u-owner" });
  });

  // Value: protects=a new key for the same address but another Fireflies user never takes over the account; fails_when=
  // the account syncs another person's meetings into this source after a key swap; why_new=account pin per source
  it("refuses a key of another Fireflies user for the same address, and pins an account connected before the pin", async () => {
    const OTHER_KEY = FIREFLIES_KEY.replace("0123", "4567");
    const otherUser = ff("user");
    (otherUser.body as { data: { user: { user_id: string } } }).data.user.user_id = "u-someone-else";
    // Each key names its own user: the connected one Owen, the new one someone else under the same address.
    const byKey: FetchFn = async (url, init) => {
      const key = (new Headers(init.headers).get("authorization") ?? "").replace(/^Bearer /, "");
      return firefliesFetch({ user: () => (key === OTHER_KEY ? otherUser : "user") }, key).fetch(url, init);
    };
    const paste = (apiKey: string) => connectApiKey({ engine: e, kek, providers: providers(), fetch: byKey, env: ENV },
      { provider: "fireflies", sourceId: SOURCE, apiKey, principalRef: "admin:operator" });
    const first = (await paste(FIREFLIES_KEY)).account;
    expect(first.config).toMatchObject({ provider_user_id: "u-owner" });
    expect(((await paste(OTHER_KEY).catch((x: unknown) => x)) as { code?: string }).code).toBe("identity_mismatch");
    // Unpinned (connected before the pin), the key it holds still names its user: another user's key is refused too.
    await e.query(`UPDATE connector_accounts SET config = config - 'provider_user_id' WHERE id = $1`, [first.id]);
    expect(((await paste(OTHER_KEY).catch((x: unknown) => x)) as { code?: string }).code).toBe("identity_mismatch");
    expect((await readCredential(e, kek, first.id))?.tokens.access_token).toBe(FIREFLIES_KEY);
    // Its own user's next key pins it.
    expect((await paste(FIREFLIES_KEY)).reconnected).toBe(true);
    expect((await getAccount(e, first.id))!.config).toEqual({ provider_user_id: "u-owner" });
    // It has no page yet and another source holds its ref: the next key gives it one of its own.
    await plainRefTwin(e, first);
    expect((await paste(FIREFLIES_KEY)).account.config).toEqual({ provider_user_id: "u-owner", ref_scope: SOURCE });
  });

  it("refuses a rejected key, a malformed key, a source of the wrong kind and a closed vault", async () => {
    const deps = { engine: e, kek, providers: providers(), env: ENV };
    const rejected = firefliesFetch({ user: () => "user" }, "a-different-key-value");
    const codeOf = async (p: Promise<unknown>) => ((await p.then(() => null, (x: unknown) => x)) as ApiKeyConnectError | null)?.code;
    expect(await codeOf(connectApiKey({ ...deps, fetch: rejected.fetch }, { provider: "fireflies", sourceId: SOURCE, apiKey: FIREFLIES_KEY, principalRef: "admin:operator" })))
      .toBe("key_rejected");
    const spy = firefliesFetch({ user: () => "user" });
    expect(await codeOf(connectApiKey({ ...deps, fetch: spy.fetch }, { provider: "fireflies", sourceId: SOURCE, apiKey: "short", principalRef: "admin:operator" })))
      .toBe("key_invalid");
    expect(await codeOf(connectApiKey({ ...deps, fetch: spy.fetch }, { provider: "fireflies", sourceId: SOURCE, apiKey: `has space ${FIREFLIES_KEY}`, principalRef: "admin:operator" })))
      .toBe("key_invalid");
    expect(spy.requests).toEqual([]);
    await registerSource(e, { id: "inbox", kind: "mailbox", pathPrefix: "mail/" });
    await collect(e, "personal", ["inbox"]);
    expect(await codeOf(connectApiKey({ ...deps, fetch: spy.fetch }, { provider: "fireflies", sourceId: "inbox", apiKey: FIREFLIES_KEY, principalRef: "admin:operator" })))
      .toBe("source_kind");
    expect(await codeOf(connectApiKey({ ...deps, fetch: spy.fetch }, { provider: "nope", sourceId: SOURCE, apiKey: FIREFLIES_KEY, principalRef: "admin:operator" })))
      .toBe("unknown_provider");
    expect(await codeOf(connectApiKey({ ...deps, kek: null, fetch: spy.fetch }, { provider: "fireflies", sourceId: SOURCE, apiKey: FIREFLIES_KEY, principalRef: "admin:operator" })))
      .toBe("connectors_disabled");
    expect(await count(e, "SELECT count(*)::int AS n FROM connector_accounts")).toBe(0);
  });

  it("backfills, then fetches only what changed, then soft-deletes a transcript the provider no longer has", async () => {
    await putPage(db.storage, { slug: "people/ana-lee", markdown_body: "Ana.", compiled_truth: { aliases: ["ana@example.net"] } });
    let list = "list-initial";
    let ids: string | Recorded = listing([{ id: "ff-t1" }, { id: "ff-t2" }]);
    const fullOf: Record<string, string> = { "ff-t1": "transcript-t1", "ff-t2": "transcript-t2", "ff-t3": "transcript-t3" };
    const world: FirefliesWorld = {
      user: () => "user",
      list: () => list,
      ids: () => ids,
      transcript: (id) => fullOf[id] ?? "not-found",
      exists: () => "not-found",
    };
    const fake = firefliesFetch(world);
    const account = await connect(fake.fetch);
    fake.requests.length = 0;

    const first = await sync(db.storage, account.id, fake.fetch, T0);
    expect(first).toMatchObject({ status: "success", stop_reason: null });
    // ff-t2 has no summary yet and its meeting is under 48 hours old: deferred, not stored half-done.
    expect(first.counts.pages_written).toBe(1);
    expect(ops(fake.requests)).toEqual(["FirefliesTranscripts", "FirefliesTranscript:ff-t1", "FirefliesTranscript:ff-t2", "FirefliesTranscriptIds"]);
    expect(fake.requests[0]!.variables).toEqual({
      fromDate: new Date(T0 - 90 * 24 * HOUR).toISOString(), toDate: new Date(T0).toISOString(), limit: 50, skip: 0,
    });
    expect(fake.requests.every(r => r.authorization === `Bearer ${FIREFLIES_KEY}`)).toBe(true);
    expect(parseTranscriptsCursor(await readCursor(e, account.id, STREAM_TRANSCRIPTS))).toEqual({
      since: new Date(T0).toISOString(), pending: { "ff-t2": { at: "2025-11-15T13:00:00.000Z", status: "processing", fails: 0 } }, checked: new Date(T0).toISOString(),
    });
    expect(await readCursor(e, account.id, STREAM_RECONCILE)).toBe(new Date(T0).toISOString());

    const t1 = (await pageOf("ff-t1", account.id))!;
    const page = (await e.query<{ markdown_body: string; compiled_truth: Record<string, unknown>; source_id: string }>(
      `SELECT markdown_body, compiled_truth, source_id FROM pages WHERE slug = $1`, [t1])).rows[0]!;
    expect(page.source_id).toBe(SOURCE);
    expect(page.compiled_truth).toMatchObject({ origin: "connector", connector: "fireflies", kind: "meeting", trust: "untrusted", external_id: "ff-t1" });
    expect(page.markdown_body).toContain("Ana Lee (00:00:01): Morning everyone. Let us look at the roadmap.");
    expect(page.markdown_body).toContain("## Summary");
    expect(page.markdown_body).toContain("The team reviewed the roadmap.");
    expect(page.markdown_body).toContain("- Send the notes");
    expect(page.markdown_body).not.toContain("owner@example.com".toUpperCase());
    expect((await readExternalTrust(e, { pages: [t1] })).pages.has(t1)).toBe(true);
    // The instruction-like line is stored as flagged outside text, never acted on.
    expect(await count(e, `SELECT count(*)::int AS n FROM documents WHERE source_id = $1 AND frontmatter->'write_gate' IS NOT NULL`, [SOURCE])).toBe(1);
    // Participants the brain knows become links; strangers only wanted entries.
    const links = (await e.query<{ target_slug: string; type: string }>(`SELECT target_slug, type FROM links WHERE source_slug = $1`, [t1])).rows;
    expect(links).toEqual([{ target_slug: "people/ana-lee", type: "attended" }]);
    expect(await count(e, `SELECT count(*)::int AS n FROM pages WHERE slug LIKE 'people/%'`)).toBe(1);
    expect((await e.query<{ event: string }>(`SELECT event FROM timeline_events WHERE slug = $1`, [t1])).rows.map(r => r.event)).toEqual(["Meeting: Roadmap sync"]);

    expect(await pageOf("ff-t2", account.id)).toBeNull();

    // An hour later: the summary of ff-t2 landed and ff-t3 is new. The deferred
    // ff-t2 is fetched first by id; ff-t1 is not fetched again.
    list = "list-delta";
    fullOf["ff-t2"] = "transcript-t2-summarized";
    fake.requests.length = 0;
    const second = await sync(db.storage, account.id, fake.fetch, T0 + HOUR);
    expect(second.status).toBe("success");
    expect(ops(fake.requests)).toEqual(["FirefliesTranscript:ff-t2", "FirefliesTranscripts", "FirefliesTranscript:ff-t3"]);
    expect(fake.requests[1]!.variables).toMatchObject({ fromDate: new Date(T0 - 48 * HOUR).toISOString(), toDate: new Date(T0 + HOUR).toISOString() });
    const t2 = (await pageOf("ff-t2", account.id))!;
    const t2body = async () => (await e.query<{ markdown_body: string }>(`SELECT markdown_body FROM pages WHERE slug = $1`, [t2])).rows[0]!.markdown_body;
    expect(await t2body()).toContain("The vendor presented an offer.");
    expect(await readCursor(e, account.id, STREAM_TRANSCRIPTS)).toBe(new Date(T0 + HOUR).toISOString());
    // Nothing changed since: the listing alone answers the next run.
    fake.requests.length = 0;
    expect((await sync(db.storage, account.id, fake.fetch, T0 + 2 * HOUR)).status).toBe("nothing_new");
    expect(ops(fake.requests)).toEqual(["FirefliesTranscripts"]);

    // A day later ff-t1, a meeting the key's owner organized, is gone: the listing misses it, the probe
    // reports it missing, and the key, then the transcript, are asked about once more.
    list = "list-empty";
    ids = "reconcile-ids";
    fake.requests.length = 0;
    const third = await sync(db.storage, account.id, fake.fetch, T0 + 25 * HOUR);
    expect(ops(fake.requests)).toEqual(["FirefliesTranscripts", "FirefliesTranscriptIds", "FirefliesTranscriptExists:ff-t1", "FirefliesUser", "FirefliesTranscriptExists:ff-t1"]);
    expect(third.counts.deletions_applied).toBe(1);
    // Soft-deleted: out of search at once, restorable until the purge removes it for good.
    expect(await count(e, `SELECT count(*)::int AS n FROM pages WHERE slug = $1 AND deleted_at IS NOT NULL`, [t1])).toBe(1);
    expect(await count(e, `SELECT count(*)::int AS n FROM documents WHERE source_path LIKE '%' || $1`, [t1])).toBe(0);
    expect((await purgeDeletedPages(e, 0)).slugs).toEqual([t1]);
    expect(await count(e, `SELECT count(*)::int AS n FROM pages WHERE slug = $1`, [t1])).toBe(0);
    expect(await rowsContaining(e, "Let us look at the roadmap")).toEqual([]);
    expect(await count(e, `SELECT count(*)::int AS n FROM links WHERE source_slug = $1`, [t1])).toBe(0);
    expect(await count(e, `SELECT count(*)::int AS n FROM pages WHERE slug = $1`, [t2])).toBe(1);
    const receipts = (await e.query<{ summary: string }>(`SELECT summary FROM ingest_log WHERE source_type = 'connector-delete'`)).rows;
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.summary).not.toContain("Roadmap");
    expect(await readCursor(e, account.id, STREAM_RECONCILE)).toBe(new Date(T0 + 25 * HOUR).toISOString());
  });

  it("links a transcript's people before its cursor moves, so an enrichment that fails is redone next run", async () => {
    await putPage(db.storage, { slug: "people/ana-lee", markdown_body: "Ana.", compiled_truth: { aliases: ["ana@example.net"] } });
    const fake = firefliesFetch({
      user: () => "user",
      list: () => "list-initial",
      ids: () => listing([{ id: "ff-t1" }, { id: "ff-t2" }]),
      transcript: (id) => ({ "ff-t1": "transcript-t1", "ff-t2": "transcript-t2-summarized" })[id] ?? "not-found",
      exists: () => "not-found",
    });
    const account = await connect(fake.fetch);
    let failOnce = true;
    const failing = new Proxy(e, {
      get(target, prop, receiver) {
        if (prop !== "query") return Reflect.get(target, prop, receiver);
        return async (sql: string, params?: unknown[]) => {
          if (failOnce && sql.includes("DELETE FROM timeline_events") && sql.includes("source_chunk_id")) {
            failOnce = false;
            throw new Error("connection reset");
          }
          return target.query(sql, params);
        };
      },
    });
    const flaky = new Proxy(db.storage, {
      get(target, prop, receiver) {
        if (prop === "engine") return () => failing;
        return Reflect.get(target, prop, receiver);
      },
    });
    expect(await sync(flaky, account.id, fake.fetch, T0)).toMatchObject({ status: "partial", stop_reason: "items_failed", counts: { items_failed: 1 } });
    expect(await readCursor(e, account.id, STREAM_TRANSCRIPTS)).toBeNull();

    expect((await sync(db.storage, account.id, fake.fetch, T0 + 60_000)).status).toBe("success");
    const t1 = (await pageOf("ff-t1", account.id))!;
    expect((await e.query<{ target_slug: string }>(`SELECT target_slug FROM links WHERE source_slug = $1`, [t1])).rows).toEqual([{ target_slug: "people/ana-lee" }]);
    expect(await count(e, `SELECT count(*)::int AS n FROM timeline_events WHERE slug = $1`, [t1])).toBe(1);
    expect(await readCursor(e, account.id, STREAM_TRANSCRIPTS)).toBe(new Date(T0 + 60_000).toISOString());
  });

  it("hard-deletes transcripts past the meeting retention window, and none while the window is off", async () => {
    const fake = firefliesFetch({
      user: () => "user",
      list: () => "list-initial",
      ids: () => listing([{ id: "ff-t1" }, { id: "ff-t2" }]),
      transcript: (id) => ({ "ff-t1": "transcript-t1", "ff-t2": "transcript-t2-summarized" })[id] ?? "not-found",
      exists: () => "not-found",
    });
    const account = await connect(fake.fetch);
    expect((await sync(db.storage, account.id, fake.fetch, T0)).status).toBe("success");
    const t1 = (await pageOf("ff-t1", account.id))!;
    expect(await count(e, `SELECT count(*)::int AS n FROM pages WHERE slug = $1`, [t1])).toBe(1);

    // A year and a day on, with the default 365-day window for meetings.
    const later = T0 + 366 * 24 * HOUR;
    const runtime = connectorRuntime(db.storage, { kek, providers: providers(), fetch: fake.fetch, env: ENV, now: () => later, sleep: async () => {} });
    const loaded = (await runtime.loadAccount(account.id))!;
    // A window set to off keeps everything.
    const kept = connectorRuntime(db.storage, { kek, providers: providers(), fetch: fake.fetch, env: { ...ENV, MEMRAIN_CONNECTOR_RETENTION_DAYS_MEETING: "off" }, now: () => later });
    expect(await kept.depsFor(loaded).sweepRetention!(db.storage, async () => {})).toBe(0);
    expect(await count(e, `SELECT count(*)::int AS n FROM pages WHERE slug = $1`, [t1])).toBe(1);

    expect(await runtime.depsFor(loaded).sweepRetention!(db.storage, async () => {})).toBe(2);
    expect(await count(e, `SELECT count(*)::int AS n FROM pages WHERE slug = $1`, [t1])).toBe(0);
    expect(await rowsContaining(e, "Let us look at the roadmap")).toEqual([]);
    const receipts = (await e.query<{ summary: string }>(`SELECT summary FROM ingest_log WHERE source_type = 'connector-delete'`)).rows;
    expect(receipts.map(r => (JSON.parse(r.summary) as { reason: string }).reason)).toEqual(["retention", "retention"]);
  });

  for (const [how, stop] of [
    ["paused", (id: string) => setAccountEnabled(e, id, false)],
    ["disconnected", (id: string) => disconnectAccount({ engine: e, kek, providers: providers(), env: ENV }, id)],
  ] as const) it(`stops a retention sweep where the account is ${how}, and the run is not reported as broken`, async () => {
    const fake = firefliesFetch({
      user: () => "user",
      list: () => "list-initial",
      ids: () => listing([{ id: "ff-t1" }, { id: "ff-t2" }]),
      transcript: (id) => ({ "ff-t1": "transcript-t1", "ff-t2": "transcript-t2-summarized" })[id] ?? "not-found",
      exists: () => "not-found",
    });
    const account = await connect(fake.fetch);
    expect((await sync(db.storage, account.id, fake.fetch, T0)).status).toBe("success");
    const meetings = () => count(e, `SELECT count(*)::int AS n FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND compiled_truth->>'part_of' IS NULL`, [SOURCE]);
    expect(await meetings()).toBe(2);

    // The owner acts right after the first page went.
    let stopped = false;
    const engine = new Proxy(e, {
      get(target, prop) {
        if (prop !== "transaction") { const v = Reflect.get(target, prop, target) as unknown; return typeof v === "function" ? v.bind(target) : v; }
        return async (fn: Parameters<Engine["transaction"]>[0]) => {
          const out = await target.transaction(fn);
          if (!stopped && await meetings() === 1) { stopped = true; await stop(account.id); }
          return out;
        };
      },
    });
    const storage = new Proxy(db.storage, { get: (target, prop, receiver) => (prop === "engine" ? () => engine : Reflect.get(target, prop, receiver)) });
    const run = await sync(storage, account.id, fake.fetch, T0 + 366 * 24 * HOUR);
    expect(stopped).toBe(true);
    expect(await meetings()).toBe(1);
    expect(run).toMatchObject({ status: "partial", stop_reason: "account_disabled", error: null, counts: { retention_deleted: 1 } });
  });

  it("deletes nothing when the listing misses a transcript the provider still has", async () => {
    const fake = firefliesFetch({
      user: () => "user",
      list: () => "list-initial",
      ids: () => listing([]),
      transcript: (id) => id === "ff-t1" ? "transcript-t1" : "transcript-t2-summarized",
      exists: (id) => ({ ...ff("probe-found-t1"), body: { data: { transcript: { id } } } }),
    });
    const account = await connect(fake.fetch);
    const run = await sync(db.storage, account.id, fake.fetch, T0);
    expect(run.status).toBe("success");
    expect(run.counts.deletions_seen).toBe(0);
    expect(await count(e, `SELECT count(*)::int AS n FROM pages WHERE source_id = $1`, [SOURCE])).toBe(2);
  });

  it("re-reads a recent transcript once a day, so an edit with unchanged listing fields still lands", async () => {
    let text = "We agreed on Tuesday.";
    const fake = firefliesFetch({
      user: () => "user",
      list: () => listing([listed("ff-edit")]),
      ids: () => listing([{ id: "ff-edit" }]),
      transcript: (id) => transcript(id, [{ speaker_name: "Ana Lee", text }]),
    });
    const account = await connect(fake.fetch);
    await sync(db.storage, account.id, fake.fetch, T0);
    const slug = (await pageOf("ff-edit", account.id))!;
    const body = async () => (await e.query<{ markdown_body: string }>(`SELECT markdown_body FROM pages WHERE slug = $1`, [slug])).rows[0]!.markdown_body;
    text = "We agreed on Thursday.";
    fake.requests.length = 0;
    await sync(db.storage, account.id, fake.fetch, T0 + 2 * HOUR);
    expect(ops(fake.requests)).toEqual(["FirefliesTranscripts"]);
    // Past midnight UTC, still inside the lookback window: fetched again.
    fake.requests.length = 0;
    await sync(db.storage, account.id, fake.fetch, T0 + 14 * HOUR);
    expect(ops(fake.requests)).toEqual(["FirefliesTranscripts", "FirefliesTranscript:ff-edit"]);
    expect(await body()).toContain("We agreed on Thursday.");
  });

  it("works through more unlisted transcripts than one run may probe instead of re-probing the first ones", async () => {
    const stored = Array.from({ length: 55 }, (_, i) => `ff-p${String(i).padStart(2, "0")}`);
    const goneUpstream = new Set(stored.slice(50));
    let listedNow = true;
    const page = (vars: Record<string, unknown>) => (listedNow ? stored : []).slice(Number(vars.skip), Number(vars.skip) + Number(vars.limit));
    const fake = firefliesFetch({
      user: () => "user",
      list: (vars) => listing(page(vars).map(id => listed(id))),
      ids: (vars) => listing(page(vars).map(id => ({ id }))),
      transcript: (id) => transcript(id, [{ speaker_name: "Ana Lee", text: `Notes for ${id}.` }]),
      exists: (id) => goneUpstream.has(id) ? "not-found" : { ...ff("probe-found-t1"), body: { data: { transcript: { id } } } },
    });
    const account = await connect(fake.fetch);
    expect((await sync(db.storage, account.id, fake.fetch, T0)).counts.pages_written).toBe(55);
    // The listing now misses every transcript, but only the last five are really gone.
    listedNow = false;
    const first = await sync(db.storage, account.id, fake.fetch, T0 + 25 * HOUR);
    expect(first.counts.deletions_seen).toBe(0);
    fake.requests.length = 0;
    const second = await sync(db.storage, account.id, fake.fetch, T0 + 26 * HOUR);
    const probed = fake.requests.filter(r => r.operation === "FirefliesTranscriptExists").map(r => String(r.variables.id));
    // Each of the five is asked about by the probe, and again before its page goes.
    expect(probed).toEqual([...stored.slice(50), ...stored.slice(50)]);
    expect(second.counts.deletions_applied).toBe(5);
    expect(await count(e, `SELECT count(*)::int AS n FROM pages WHERE source_id = $1 AND deleted_at IS NULL`, [SOURCE])).toBe(50);
    // The cycle is complete: the next reconcile waits a day again.
    fake.requests.length = 0;
    await sync(db.storage, account.id, fake.fetch, T0 + 27 * HOUR);
    expect(fake.requests.map(r => r.operation)).toEqual(["FirefliesTranscripts"]);
  });

  it("fetches only as many transcripts as the run may store, and finishes the window over several runs", async () => {
    // Older than the lookback, so a transcript's version does not change between runs.
    const all = Array.from({ length: 30 }, (_, i) => listed(`ff-cap-${String(i).padStart(2, "0")}`, { date: T0 - 10 * 24 * HOUR - i * HOUR }));
    const fake = firefliesFetch({
      user: () => "user",
      list: (vars) => listing(all.slice(Number(vars.skip), Number(vars.skip) + Number(vars.limit))),
      ids: () => listing(all.map(t => ({ id: t.id }))),
      transcript: (id) => transcript(id, [{ speaker_name: "Ana Lee", text: `Notes for ${id}.` }], { date: all.find(t => t.id === id)!.date }),
    });
    const account = await connect(fake.fetch);
    const env = { ...ENV, MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "10" };
    const runAt = async (at: number) => {
      const runtime = connectorRuntime(db.storage, {
        kek, providers: providers(), fetch: fake.fetch, env, now: () => at, sleep: async () => {}, embedFn: async (t: string) => deterministicEmbed(t),
      });
      const loaded = (await runtime.loadAccount(account.id))!;
      return runConnectorSync(db.storage, loaded, runtime.depsFor(loaded));
    };
    const fetched = () => fake.requests.filter(r => r.operation === "FirefliesTranscript").length;

    fake.requests.length = 0;
    const first = await runAt(T0);
    expect(first).toMatchObject({ status: "partial", stop_reason: "item_cap_reached" });
    // The 15 the cap would have dropped are never fetched, so no request of the daily quota is wasted.
    expect(fetched()).toBe(10);
    expect(parseTranscriptsCursor(await readCursor(e, account.id, STREAM_TRANSCRIPTS)).since).toBeNull();

    await runAt(T0 + HOUR);
    await runAt(T0 + 2 * HOUR);
    expect(fetched()).toBe(30);
    expect(await count(e, `SELECT count(*)::int AS n FROM connector_items WHERE account_id = $1 AND page_slug IS NOT NULL`, [account.id])).toBe(30);
    // The window's end is committed only once every transcript in it is stored.
    expect(await readCursor(e, account.id, STREAM_TRANSCRIPTS)).toBe(new Date(T0 + 2 * HOUR).toISOString());
  });

  // Value: protects=a meeting held while the first listing takes several runs is stored by the next run although the
  // day's history allowance is used up, with a cursor from before too; fails_when=it waits for the listing's turn, or
  // the look closes the window; why_new=the test above adds no meeting between its runs.
  it("reads new transcripts first in every run of a first listing that takes several", async () => {
    // Listed oldest first: nothing about the order is documented.
    const all = Array.from({ length: 12 }, (_, i) => listed(`ff-old-${String(i).padStart(2, "0")}`, { date: T0 - (30 - i) * 24 * HOUR }));
    const fake = firefliesFetch({
      user: () => "user",
      list: (vars) => listing(all.filter(t => t.date >= Date.parse(String(vars.fromDate)) && t.date <= Date.parse(String(vars.toDate))).slice(Number(vars.skip), Number(vars.skip) + Number(vars.limit))),
      ids: () => listing(all.map(t => ({ id: t.id }))),
      transcript: (id) => transcript(id, [{ speaker_name: "Ana Lee", text: `Notes for ${id}.` }], { date: all.find(t => t.id === id)?.date ?? T0 }),
    });
    const account = await connect(fake.fetch);
    const env = { ...ENV, MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "3", MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY: "3" };
    const runAt = async (at: number) => {
      const runtime = connectorRuntime(db.storage, {
        kek, providers: providers(), fetch: fake.fetch, env, now: () => at, sleep: async () => {}, embedFn: async (t: string) => deterministicEmbed(t),
      });
      const loaded = (await runtime.loadAccount(account.id))!;
      return runConnectorSync(db.storage, loaded, runtime.depsFor(loaded));
    };
    const stored = async () => (await e.query<{ id: string }>(`SELECT external_id AS id FROM connector_items WHERE account_id = $1 AND page_slug IS NOT NULL ORDER BY 1`, [account.id])).rows.map(r => r.id);
    const cursor = async () => parseTranscriptsCursor(await readCursor(e, account.id, STREAM_TRANSCRIPTS));

    await runAt(T0);
    expect(await stored()).toEqual(["ff-old-00", "ff-old-01", "ff-old-02"]);
    expect(await cursor()).toMatchObject({ since: null, live: new Date(T0).toISOString() });
    all.push(listed("ff-new-1", { date: T0 + HOUR / 2 }));
    await runAt(T0 + HOUR);
    expect(await stored()).toEqual(["ff-new-1", "ff-old-00", "ff-old-01", "ff-old-02"]);

    // A window an earlier release left open, with one transcript still waiting on its summary.
    await writeCursor(e, account.id, STREAM_TRANSCRIPTS, JSON.stringify({
      v: 2, since: null, pending: { "ff-wait": { at: new Date(T0).toISOString(), status: "processing", fails: 0 } }, checked: new Date(T0).toISOString(),
    }));
    all.push(listed("ff-new-2", { date: T0 + 1.5 * HOUR }));
    await runAt(T0 + 2 * HOUR);
    expect(await stored()).toEqual(["ff-new-1", "ff-new-2", "ff-old-00", "ff-old-01", "ff-old-02"]);
    expect(Object.keys((await cursor()).pending)).toEqual(["ff-wait"]);

    for (let day = 1; day < 5; day++) await runAt(T0 + day * 24 * HOUR);
    expect(await stored()).toEqual([...all.map(t => t.id), "ff-wait"].sort());
    expect(await cursor()).toMatchObject({ since: new Date(T0 + 4 * 24 * HOUR).toISOString() });
    expect((await cursor()).live).toBeUndefined();
    expect(await count(e, `SELECT max(n)::int AS n FROM (SELECT count(*) AS n FROM page_versions GROUP BY slug) v`)).toBe(1);
  });

  it("under a daily cap, stores new transcripts before re-reading the recent ones it already has", async () => {
    // All six are recent: each is re-read once a day while it is (see the case above).
    const recent = Array.from({ length: 6 }, (_, i) => listed(`ff-new-${i}`, { date: T0 - 5 * HOUR - i * 60_000 }));
    const fake = firefliesFetch({
      user: () => "user",
      list: (vars) => listing(recent.slice(Number(vars.skip), Number(vars.skip) + Number(vars.limit))),
      ids: () => listing(recent.map(t => ({ id: t.id }))),
      transcript: (id) => transcript(id, [{ speaker_name: "Ana Lee", text: `Notes for ${id}.` }], { date: recent.find(t => t.id === id)!.date }),
    });
    const account = await connect(fake.fetch);
    // A first listing takes three of the four; the fourth is kept for new items.
    await e.query(`UPDATE connector_accounts SET item_cap_daily = 4 WHERE id = $1`, [account.id]);
    const stored = async () => count(e, `SELECT count(*)::int AS n FROM connector_items WHERE account_id = $1 AND page_slug IS NOT NULL`, [account.id]);

    expect((await sync(db.storage, account.id, fake.fetch, T0)).stop_reason).toBe("item_cap_reached");
    expect(await stored()).toBe(3);
    fake.requests.length = 0;
    // The next UTC day the first three are due a re-read, but the three never stored go first.
    // All are of the last two days, so no longer part of the first listing: the fourth place is theirs too.
    await sync(db.storage, account.id, fake.fetch, T0 + 24 * HOUR);
    expect(await stored()).toBe(6);
    expect(ops(fake.requests).filter(op => op.startsWith("FirefliesTranscript:"))).toEqual(["FirefliesTranscript:ff-new-3", "FirefliesTranscript:ff-new-4", "FirefliesTranscript:ff-new-5", "FirefliesTranscript:ff-new-0"]);
  });

  // Value: protects=a transcript somebody else unshared keeps its page; fails_when=object_not_found alone deletes;
  // why_new=the other cases here are the owner's own meetings; seam=none
  it("keeps the pages of other people's meetings the key no longer shows, until a listing names them again", async () => {
    const many = Array.from({ length: 12 }, (_, i) => `ff-m${i}`);
    let gone = false;
    const fake = firefliesFetch({
      user: () => "user",
      list: () => listing(gone ? [] : many.map(id => listed(id))),
      ids: () => listing(gone ? [] : many.map(id => ({ id }))),
      transcript: (id) => transcript(id, [{ speaker_name: "Ana Lee", text: `Notes for ${id}.` }], { organizer_email: "ana@example.net" }),
      exists: () => "not-found",
    });
    const account = await connect(fake.fetch);
    expect((await sync(db.storage, account.id, fake.fetch, T0)).counts.pages_written).toBe(12);
    gone = true;
    const run = await sync(db.storage, account.id, fake.fetch, T0 + 25 * HOUR);
    expect(run.counts.deletions_seen).toBe(12);
    expect(run.counts.deletions_held).toBe(12);
    expect(run.counts.deletions_applied).toBe(0);
    expect(await count(e, `SELECT count(*)::int AS n FROM pages WHERE source_id = $1`, [SOURCE])).toBe(12);
    const notices = (await e.query<{ kind: string }>(`SELECT kind FROM connector_notices WHERE account_id = $1 AND resolved_at IS NULL`, [account.id])).rows;
    expect(notices.map(n => n.kind)).toEqual(["mass_delete_held"]);
    const held = () => count(e, `SELECT count(*)::int AS n FROM connector_items WHERE account_id = $1 AND proof_state = 'access_lost'`, [account.id]);
    expect(await held()).toBe(12);
    // Shared again: the next reconcile lists them, and nothing waits any more.
    gone = false;
    await sync(db.storage, account.id, fake.fetch, T0 + 50 * HOUR);
    expect(await held()).toBe(0);
    expect(await count(e, `SELECT count(*)::int AS n FROM pages WHERE source_id = $1 AND deleted_at IS NULL`, [SOURCE])).toBe(12);
  });

  it("parks the account as needs_reconnect when Fireflies refuses the key, keeping the cursor", async () => {
    let refuse: string | null = null;
    const world: FirefliesWorld = {
      user: () => "user",
      list: () => refuse ?? "list-initial",
      ids: () => listing([{ id: "ff-t1" }, { id: "ff-t2" }]),
      transcript: (id) => id === "ff-t1" ? "transcript-t1" : "transcript-t2-summarized",
    };
    const fake = firefliesFetch(world);
    const account = await connect(fake.fetch);
    await sync(db.storage, account.id, fake.fetch, T0);
    const cursor = await readCursor(e, account.id, STREAM_TRANSCRIPTS);
    expect(cursor).toBe(new Date(T0).toISOString());

    for (const recorded of ["auth-failed", "auth-failed-401"]) {
      refuse = recorded;
      await e.query(`UPDATE connector_accounts SET status = 'active', status_reason = NULL WHERE id = $1`, [account.id]);
      const run = await sync(db.storage, account.id, fake.fetch, T0 + 25 * HOUR);
      expect(run).toMatchObject({ status: "auth_required", stop_reason: "needs_reconnect" });
      expect(JSON.stringify(run)).not.toContain(FIREFLIES_KEY);
      expect((await getAccount(e, account.id))?.status).toBe("needs_reconnect");
      expect(await readCursor(e, account.id, STREAM_TRANSCRIPTS)).toBe(cursor);
    }
    const notices = (await e.query<{ kind: string }>(`SELECT kind FROM connector_notices WHERE account_id = $1 AND resolved_at IS NULL`, [account.id])).rows;
    expect(notices.map(n => n.kind)).toEqual(["needs_reconnect"]);
    expect(await count(e, `SELECT count(*)::int AS n FROM pages WHERE source_id = $1`, [SOURCE])).toBe(2);

    // Saving a working key again resumes the account where it stopped.
    refuse = null;
    const again = await connectApiKey({ engine: e, kek, providers: providers(), fetch: fake.fetch, env: ENV },
      { provider: "fireflies", sourceId: SOURCE, apiKey: FIREFLIES_KEY, principalRef: "admin:operator" });
    expect(again.reconnected).toBe(true);
    expect((await getAccount(e, account.id))?.status).toBe("active");
    // ...and answers the reconnect notice at once, without waiting for a clean run.
    expect((await e.query(`SELECT kind FROM connector_notices WHERE account_id = $1 AND resolved_at IS NULL`, [account.id])).rows).toEqual([]);
  });

  it("stores a long transcript whole across part pages and keeps the key out of every row", async () => {
    const canary = "quokkacanary4471";
    const sentences = [
      ...Array.from({ length: 200 }, (_, i) => ({ speaker_name: i % 2 ? "Ana Lee" : "Bo Park", text: `Line ${i} about the roadmap and its many details.` })),
      { speaker_name: "Ana Lee", text: `Someone pasted ${FIREFLIES_KEY} here. The code word is ${canary}.` },
    ];
    // The title reaches the chronicle through enrichment, so the key there must be swept too.
    const title = `Standup ${FIREFLIES_KEY}`;
    const fake = firefliesFetch({
      user: () => "user",
      list: () => listing([listed("ff-long", { title })]),
      ids: () => listing([{ id: "ff-long" }]),
      transcript: () => transcript("ff-long", sentences, { title }),
    });
    const account = await connect(fake.fetch);
    const run = await sync(db.storage, account.id, fake.fetch, T0, 2048);
    expect(run.status).toBe("success");
    const slug = (await pageOf("ff-long", account.id))!;
    const parts = (await e.query<{ slug: string; markdown_body: string }>(
      `SELECT slug, markdown_body FROM pages WHERE compiled_truth->>'part_of' = $1 ORDER BY slug`, [slug])).rows;
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.at(-1)!.markdown_body).toContain(canary);
    expect(await rowsContaining(e, FIREFLIES_KEY)).toEqual([]);
  });

  // Value: protects=a meeting Fireflies is still processing is stored once, whole, with its summary;
  // fails_when=the listing stores a transcript before its summary exists and never fetches it by id again;
  // why_new=no case deferred a transcript before; seam=the real engine and recorded GraphQL shapes.
  it("defers a meeting still processing, then stores it once its summary arrives", async () => {
    let summary: Record<string, unknown> | null = null;
    let status = "processing";
    const fake = firefliesFetch({
      user: () => "user",
      list: () => listing([listed("ff-fresh", { date: T0 - HOUR, meeting_info: { summary_status: status } })]),
      ids: () => listing([{ id: "ff-fresh" }]),
      transcript: (id) => transcript(id, [{ speaker_name: "Ana Lee", text: "Kick-off." }],
        { date: T0 - HOUR, dateString: new Date(T0 - HOUR).toISOString(), summary, meeting_info: { summary_status: status } }),
    });
    const account = await connect(fake.fetch);
    const first = await sync(db.storage, account.id, fake.fetch, T0);
    expect(first.counts.pages_written).toBe(0);
    expect(await pageOf("ff-fresh", account.id)).toBeNull();
    expect(parseTranscriptsCursor(await readCursor(e, account.id, STREAM_TRANSCRIPTS))).toEqual({
      since: new Date(T0).toISOString(), pending: { "ff-fresh": { at: new Date(T0 - HOUR).toISOString(), status: "processing", fails: 0 } },
      checked: new Date(T0).toISOString(),
    });

    // While the listing shows the same summary status, the deferred transcript is not
    // fetched again, an hour later or five: each fetch costs quota.
    for (const at of [T0 + 10 * 60_000, T0 + 2 * HOUR, T0 + 5 * HOUR]) {
      fake.requests.length = 0;
      await sync(db.storage, account.id, fake.fetch, at);
      expect(ops(fake.requests)).toEqual(["FirefliesTranscripts"]);
    }
    expect(await pageOf("ff-fresh", account.id)).toBeNull();

    summary = { overview: "The summary arrived." };
    status = "processed";
    fake.requests.length = 0;
    const second = await sync(db.storage, account.id, fake.fetch, T0 + 5 * HOUR + 10 * 60_000);
    expect(second.counts.pages_written).toBe(1);
    // The listing shows the status moved, so it is fetched from there.
    expect(ops(fake.requests)).toEqual(["FirefliesTranscripts", "FirefliesTranscript:ff-fresh"]);
    const slug = (await pageOf("ff-fresh", account.id))!;
    expect((await e.query<{ markdown_body: string }>(`SELECT markdown_body FROM pages WHERE slug = $1`, [slug])).rows[0]!.markdown_body)
      .toContain("The summary arrived.");
    expect(await readCursor(e, account.id, STREAM_TRANSCRIPTS)).toBe(new Date(T0 + 5 * HOUR + 10 * 60_000).toISOString());
  });

  // Value: protects=a deferred transcript whose fetch keeps failing neither blocks the queue nor costs requests
  // forever; fails_when=a failed drain fetch blocks the checkpoint, or the id is never dropped; why_new=review finding;
  // seam=the real engine, a Fireflies internal error recorded in a 200 body.
  it("keeps a failing deferred transcript from blocking the queue, and drops it after three failures", async () => {
    const internalError: Recorded = { status: 200, headers: { "content-type": "application/json" },
      body: { data: null, errors: [{ message: "boom", code: "internal_server_error", extensions: { code: "internal_server_error", status: 500 } }] } };
    let listBad = false;
    const fake = firefliesFetch({
      user: () => "user",
      list: () => listing(listBad ? [listed("ff-bad", { date: T0 - 3 * HOUR })] : []),
      ids: () => listing([{ id: "ff-ok" }]),
      transcript: (id) => id === "ff-ok"
        ? transcript(id, [{ speaker_name: "Ana Lee", text: "Fine." }], { date: T0 - 50 * HOUR, dateString: new Date(T0 - 50 * HOUR).toISOString() })
        : internalError,
    });
    const account = await connect(fake.fetch);
    await writeCursor(e, account.id, STREAM_TRANSCRIPTS, JSON.stringify({
      v: 2, since: new Date(T0 - HOUR).toISOString(),
      pending: {
        "ff-bad": { at: new Date(T0 - 3 * HOUR).toISOString(), status: null, fails: 0 },
        "ff-ancient": { at: new Date(T0 - 8 * 24 * HOUR).toISOString(), status: null, fails: 0 },
        "ff-ok": { at: new Date(T0 - 50 * HOUR).toISOString(), status: null, fails: 0 },
      },
    }));
    const pendingNow = async () => parseTranscriptsCursor(await readCursor(e, account.id, STREAM_TRANSCRIPTS)).pending;

    const first = await sync(db.storage, account.id, fake.fetch, T0);
    // ff-ok is stored and leaves the queue; the past-age ff-ancient is dropped at its first failure and held.
    expect(await pageOf("ff-ok", account.id)).not.toBeNull();
    expect(first.counts.items_held).toBe(1);
    expect(await pendingNow()).toEqual({ "ff-bad": { at: new Date(T0 - 3 * HOUR).toISOString(), status: null, fails: 1 } });

    await sync(db.storage, account.id, fake.fetch, T0 + HOUR);
    expect((await pendingNow())["ff-bad"]!.fails).toBe(2);
    const third = await sync(db.storage, account.id, fake.fetch, T0 + 2 * HOUR);
    // ff-bad, and ff-ancient again: its hold was over, and fetching it by id failed once more.
    expect(third.counts.items_held).toBe(2);
    expect(await pendingNow()).toEqual({});
    // Listed again while held, it waits out its hold (the engine's back-off) instead of being fetched every run.
    listBad = true;
    fake.requests.length = 0;
    await sync(db.storage, account.id, fake.fetch, T0 + 2 * HOUR + 30 * 60_000);
    expect(ops(fake.requests)).not.toContain("FirefliesTranscript:ff-bad");
  });

  // Value: protects=a transcript whose old version used up its tries is read again once Fireflies lists it changed, and
  // not before; fails_when=the hold suppresses the transcript by its id alone; why_new=the other hold test lists it unchanged.
  it("reads a held transcript again only when its listed version changed", async () => {
    const broken: Recorded = { status: 200, headers: { "content-type": "application/json" },
      body: { data: null, errors: [{ message: "boom", code: "internal_server_error" }] } };
    let title = "Planning";
    let answer: Recorded = broken;
    const fake = firefliesFetch({
      user: () => "user", list: () => listing([listed("ff-held", { title })]), ids: () => listing([{ id: "ff-held" }]), transcript: () => answer,
    });
    const account = await connect(fake.fetch);
    for (let i = 0; i < 3; i++) await sync(db.storage, account.id, fake.fetch, T0 + i * 60_000);
    await e.query(`UPDATE connector_items SET fail_count = 10 WHERE account_id = $1 AND external_id = 'ff-held' AND held_reason IS NOT NULL`, [account.id]);
    answer = transcript("ff-held", [{ speaker_name: "Ana Lee", text: "Hello." }], { title: "Planning, final" });
    fake.requests.length = 0;
    await sync(db.storage, account.id, fake.fetch, T0 + 5 * 60_000);
    expect(ops(fake.requests)).not.toContain("FirefliesTranscript:ff-held");
    title = "Planning, final";
    await sync(db.storage, account.id, fake.fetch, T0 + 6 * 60_000);
    expect(ops(fake.requests)).toContain("FirefliesTranscript:ff-held");
    expect(await pageOf("ff-held", account.id)).not.toBeNull();
  });

  // Value: protects=an outage while a transcript is fetched stops the run and blames no transcript, listed, deferred or
  // held; fails_when=the 5xx counts as that transcript's failure and spends its tries; why_new=the queue test above has
  // an error of the transcript itself, in a 200 body.
  it("takes a 5xx on a transcript's detail for an outage, not for the transcript's failure", async () => {
    const down: Recorded = { status: 503, headers: { "content-type": "application/json" }, body: {} };
    let list: unknown[] = [];
    const fake = firefliesFetch({ user: () => "user", list: () => listing(list), ids: () => listing([]), transcript: () => down });
    const account = await connect(fake.fetch);
    const cursor = JSON.stringify({
      v: 2, since: new Date(T0 - HOUR).toISOString(), pending: { "ff-wait": { at: new Date(T0 - 3 * HOUR).toISOString(), status: null, fails: 2 } },
    });
    await writeCursor(e, account.id, STREAM_TRANSCRIPTS, cursor);
    expect(await sync(db.storage, account.id, fake.fetch, T0)).toMatchObject({ status: "partial", error_class: "server_error", http_status: 503 });
    expect(await readCursor(e, account.id, STREAM_TRANSCRIPTS)).toBe(cursor);

    await writeCursor(e, account.id, STREAM_TRANSCRIPTS, new Date(T0 - HOUR).toISOString());
    list = [listed("ff-new")];
    expect(await sync(db.storage, account.id, fake.fetch, T0 + HOUR)).toMatchObject({ error_class: "server_error", counts: { items_failed: 0 } });
    expect(await count(e, `SELECT count(*)::int AS n FROM connector_items WHERE account_id = $1`, [account.id])).toBe(0);

    await e.query(`INSERT INTO connector_items (account_id, external_id, external_version, fail_count, held_reason, held_until) VALUES ($1, 'ff-parked', 'v1', 3, 'invalid_transcript', $2)`,
      [account.id, new Date(T0).toISOString()]);
    list = [];
    await sync(db.storage, account.id, fake.fetch, T0 + 2 * HOUR);
    expect((await e.query(`SELECT external_version, fail_count, held_reason FROM connector_items WHERE account_id = $1`, [account.id])).rows)
      .toEqual([{ external_version: "v1", fail_count: 3, held_reason: "invalid_transcript" }]);
  });

  // Value: protects=a deferred transcript cannot wait forever, and one deleted upstream leaves the queue;
  // fails_when=the seven-day ceiling or the not-found drop is lost; why_new=new queue; seam=cursor written as a run leaves it.
  it("stores a deferred transcript past seven days as it is, and drops one Fireflies no longer has", async () => {
    const fake = firefliesFetch({
      user: () => "user",
      list: () => listing([]),
      ids: () => listing([{ id: "ff-old" }]),
      // Its date moved to an hour ago, so only the seven-day ceiling can end the wait.
      transcript: (id) => id === "ff-old" ? transcript(id, [{ speaker_name: "Ana Lee", text: "Still no summary." }], { date: T0 - HOUR, dateString: new Date(T0 - HOUR).toISOString(), summary: null }) : "not-found",
    });
    const account = await connect(fake.fetch);
    await writeCursor(e, account.id, STREAM_TRANSCRIPTS, JSON.stringify({
      v: 2, since: new Date(T0 - HOUR).toISOString(),
      pending: { "ff-old": new Date(T0 - 8 * 24 * HOUR).toISOString(), "ff-gone": new Date(T0 - 2 * HOUR).toISOString() },
    }));
    const run = await sync(db.storage, account.id, fake.fetch, T0);
    expect(run.counts.pages_written).toBe(1);
    expect(await pageOf("ff-old", account.id)).not.toBeNull();
    expect(await pageOf("ff-gone", account.id)).toBeNull();
    expect(ops(fake.requests).slice(-4)).toEqual(["FirefliesTranscript:ff-old", "FirefliesTranscript:ff-gone", "FirefliesTranscripts", "FirefliesTranscriptIds"]);
    expect(await readCursor(e, account.id, STREAM_TRANSCRIPTS)).toBe(new Date(T0).toISOString());
  });

  // Value: protects=one account's deferred transcripts are never fetched with another account's key;
  // fails_when=pending state leaks across accounts; why_new=new queue; seam=two real accounts on two sources.
  it("never hands one account's deferred transcripts to another account", async () => {
    const a = firefliesFetch({
      user: () => "user",
      list: () => listing([listed("ff-proc", { date: T0 - HOUR })]),
      ids: () => listing([]),
      transcript: (id) => transcript(id, [{ speaker_name: "Ana Lee", text: "Processing." }], { date: T0 - HOUR, summary: null }),
    });
    const first = await connect(a.fetch);
    await sync(db.storage, first.id, a.fetch, T0);
    expect(Object.keys(parseTranscriptsCursor(await readCursor(e, first.id, STREAM_TRANSCRIPTS)).pending)).toEqual(["ff-proc"]);

    const otherKey = ["ff", "key", "fedcba9876543210"].join("-");
    const otherUser = ff("user");
    (otherUser.body as { data: { user: { email: string } } }).data.user.email = "other@example.com";
    const b = firefliesFetch({ user: () => otherUser, list: () => listing([]), ids: () => listing([]), transcript: () => "not-found" }, otherKey);
    await registerSource(e, { id: "meet2", kind: "meeting", pathPrefix: "meeting2/" });
    await collect(e, "calls", ["meet2"], { visibility: "restricted" });
    const { account: second } = await connectApiKey({ engine: e, kek, providers: providers(), fetch: b.fetch, env: ENV },
      { provider: "fireflies", sourceId: "meet2", apiKey: otherKey, principalRef: "admin:operator" });
    await setAccountEnabled(e, second.id, true);
    expect(second.id).not.toBe(first.id);
    b.requests.length = 0;
    await sync(db.storage, second.id, b.fetch, T0 + 60_000);
    expect(ops(b.requests)).not.toContain("FirefliesTranscript:ff-proc");
    expect(ops(b.requests)[0]).toBe("FirefliesTranscripts");
  });

  // Value: protects=a listing that never ends stops with a named error instead of walking forever;
  // fails_when=the per-pass page ceiling is lost; why_new=new walk; seam=a listing that ignores skip.
  it("stops an endless listing with listing_unbounded", async () => {
    const all = Array.from({ length: 60 }, (_, i) => listed(`ff-loop-${i}`, { date: T0 - 10 * 24 * HOUR - i * HOUR }));
    const fake = firefliesFetch({
      user: () => "user",
      // Every request answers the first page, whatever its skip.
      list: (vars) => listing(all.slice(0, Number(vars.limit))),
      ids: (vars) => listing(all.slice(Number(vars.skip), Number(vars.skip) + Number(vars.limit)).map(t => ({ id: t.id }))),
      transcript: (id) => transcript(id, [{ speaker_name: "Ana Lee", text: `Notes for ${id}.` }], { date: all.find(t => t.id === id)!.date }),
    });
    const account = await connect(fake.fetch);
    const run = await sync(db.storage, account.id, fake.fetch, T0);
    expect(run.stop_reason).toBe("fetch_failed");
    expect(run.error).toContain("listing_unbounded");
    expect(fake.requests.filter(r => r.operation === "FirefliesTranscripts")).toHaveLength(400);
    expect(parseTranscriptsCursor(await readCursor(e, account.id, STREAM_TRANSCRIPTS)).since).toBeNull();
  }, 20_000);

  // Value: protects=an arrival during the walk is still listed in the same run, and the window closes only
  // after a pass adds nothing; fails_when=the walk is a single pass or closes on an unstable pass;
  // why_new=new walk; seam=a listing whose offsets shift after its first page.
  it("walks the window to a fixed point when a transcript arrives mid-listing", async () => {
    const older = Array.from({ length: 60 }, (_, i) => listed(`ff-s-${String(i).padStart(2, "0")}`, { date: T0 - 10 * 24 * HOUR - i * HOUR }));
    let current = older;
    let listCalls = 0;
    const fake = firefliesFetch({
      user: () => "user",
      list: (vars) => {
        const page = current.slice(Number(vars.skip), Number(vars.skip) + Number(vars.limit));
        // Newest first: a transcript landing after the first page pushes everything down one place.
        if (++listCalls === 1) current = [listed("ff-s-new", { date: T0 - 9 * 24 * HOUR }), ...older];
        return listing(page);
      },
      ids: (vars) => listing(current.slice(Number(vars.skip), Number(vars.skip) + Number(vars.limit)).map(t => ({ id: t.id }))),
      transcript: (id) => transcript(id, [{ speaker_name: "Ana Lee", text: `Notes for ${id}.` }], { date: current.find(t => t.id === id)!.date }),
    });
    const account = await connect(fake.fetch);
    const run = await sync(db.storage, account.id, fake.fetch, T0);
    expect(run.status).toBe("success");
    const fetchedIds = fake.requests.filter(r => r.operation === "FirefliesTranscript").map(r => String(r.variables.id));
    expect(fetchedIds.sort()).toEqual(current.map(t => t.id).sort());
    expect(new Set(fetchedIds).size).toBe(61);
    // Pass 1 missed the arrival, pass 2 found it, pass 3 found nothing new and closed the window.
    expect(listCalls).toBe(6);
    expect(await readCursor(e, account.id, STREAM_TRANSCRIPTS)).toBe(new Date(T0).toISOString());
  });

  // Value: protects=a listing that keeps shifting never closes its window on an incomplete walk;
  // fails_when=the cursor moves after MAX_LISTING_PASSES unstable passes; why_new=new walk; seam=as above.
  it("leaves the window open when the listing keeps changing on every pass", async () => {
    const base = Array.from({ length: 60 }, (_, i) => listed(`ff-u-${String(i).padStart(2, "0")}`, { date: T0 - 10 * 24 * HOUR - i * HOUR }));
    let current = base;
    let arrivals = 0;
    const fake = firefliesFetch({
      user: () => "user",
      list: (vars) => {
        const page = current.slice(Number(vars.skip), Number(vars.skip) + Number(vars.limit));
        // A new transcript arrives at the start of every pass.
        if (Number(vars.skip) === 0) current = [listed(`ff-u-new-${++arrivals}`, { date: T0 - 9 * 24 * HOUR + arrivals * HOUR }), ...current];
        return listing(page);
      },
      ids: (vars) => listing(current.slice(Number(vars.skip), Number(vars.skip) + Number(vars.limit)).map(t => ({ id: t.id }))),
      transcript: (id) => transcript(id, [{ speaker_name: "Ana Lee", text: `Notes for ${id}.` }], { date: current.find(t => t.id === id)!.date }),
    });
    const account = await connect(fake.fetch);
    await sync(db.storage, account.id, fake.fetch, T0);
    expect(fake.requests.filter(r => r.operation === "FirefliesTranscripts")).toHaveLength(6);
    expect(parseTranscriptsCursor(await readCursor(e, account.id, STREAM_TRANSCRIPTS)).since).toBeNull();
  });

  // Value: protects=an upgrade keeps the cursor older releases wrote (ISO text) instead of re-reading 90 days;
  // fails_when=the cursor parser accepts only the JSON form; why_new=the cursor gained a second form; seam=a stored legacy cursor.
  it("resumes from a legacy ISO cursor without a 90-day backfill", async () => {
    const fake = firefliesFetch({ user: () => "user", list: () => listing([]), ids: () => listing([]) });
    const account = await connect(fake.fetch);
    const since = new Date(T0 - 6 * HOUR).toISOString();
    await writeCursor(e, account.id, STREAM_TRANSCRIPTS, since);
    fake.requests.length = 0;
    await sync(db.storage, account.id, fake.fetch, T0);
    expect(fake.requests[0]!.variables).toMatchObject({ fromDate: new Date(T0 - 6 * HOUR - 48 * HOUR).toISOString(), toDate: new Date(T0).toISOString() });
    expect(await readCursor(e, account.id, STREAM_TRANSCRIPTS)).toBe(new Date(T0).toISOString());
  });

  // Value: protects=a stored transcript waiting on Fireflies again is never reported deleted;
  // fails_when=the reconcile probes deferred ids; why_new=new queue; seam=the reconcile stream on the same cursor.
  it("never probes a deferred transcript for deletion", async () => {
    let summary: Record<string, unknown> | null = { overview: "First pass." };
    const fake = firefliesFetch({
      user: () => "user",
      list: () => listing([listed("ff-redo")]),
      ids: () => listing([]),
      transcript: (id) => transcript(id, [{ speaker_name: "Ana Lee", text: "Text." }], { summary }),
      exists: () => "not-found",
    });
    const account = await connect(fake.fetch);
    expect((await sync(db.storage, account.id, fake.fetch, T0)).counts.pages_written).toBe(1);
    // Fireflies is regenerating the summary: the daily re-read finds none and defers it.
    summary = null;
    await sync(db.storage, account.id, fake.fetch, T0 + 14 * HOUR);
    expect(Object.keys(parseTranscriptsCursor(await readCursor(e, account.id, STREAM_TRANSCRIPTS)).pending)).toEqual(["ff-redo"]);
    fake.requests.length = 0;
    const run = await sync(db.storage, account.id, fake.fetch, T0 + 25 * HOUR);
    expect(ops(fake.requests)).not.toContain("FirefliesTranscriptExists:ff-redo");
    expect(run.counts.deletions_seen).toBe(0);
    expect(await pageOf("ff-redo", account.id)).not.toBeNull();
  });

  // Value: protects=a longer history for Fireflies; fails_when=the adapter has no older load, moves the live cursor for it,
  // reads twice what is stored, or spends the key's day on it; why_new=older items (older.ts); seam=the runtime over a listing filtered by date.
  describe("older meetings", () => {
    const DAY = 24 * HOUR;
    const iso = (days: number) => new Date(T0 - days * DAY).toISOString();
    /** Fireflies holding `ages` (days before T0), listed newest first between the asked dates. */
    const holding = (ages: number[]) => {
      const all = ages.map(d => listed(`ff-d${String(d).padStart(4, "0")}`, { date: T0 - d * DAY })).sort((a, b) => b.date - a.date);
      const cut = <T>(rows: T[], vars: Record<string, unknown>) => rows.slice(Number(vars.skip), Number(vars.skip) + Number(vars.limit));
      return firefliesFetch({
        user: () => "user",
        list: (vars) => listing(cut(all.filter(t => t.date > Date.parse(String(vars.fromDate)) && t.date < Date.parse(String(vars.toDate))), vars)),
        ids: (vars) => listing(cut(all, vars).map(t => ({ id: t.id }))),
        transcript: (id) => {
          const date = all.find(t => t.id === id)!.date;
          return transcript(id, [{ speaker_name: "Ana Lee", text: `Notes for ${id}.` }], { date, dateString: new Date(date).toISOString() });
        },
      });
    };
    const choose = (id: string, config: Record<string, unknown>) =>
      e.query(`UPDATE connector_accounts SET config = config || $2::text::jsonb WHERE id = $1`, [id, JSON.stringify(config)]);
    const run = async (fake: { fetch: FetchFn }, id: string, at: number, env: NodeJS.ProcessEnv = {}) => {
      const runtime = connectorRuntime(db.storage, {
        kek, providers: providers(), fetch: fake.fetch, env: { ...ENV, ...env }, now: () => at, sleep: async () => {}, embedFn: async (t: string) => deterministicEmbed(t),
      });
      const loaded = (await runtime.loadAccount(id))!;
      return runConnectorSync(db.storage, loaded, runtime.depsFor(loaded));
    };
    const fetchedIds = (fake: { requests: FirefliesRequest[] }) => fake.requests.filter(r => r.operation === "FirefliesTranscript").map(r => String(r.variables.id));
    const pages = async () => (await e.query<{ external_id: string }>(
      `SELECT ci.external_id FROM connector_items ci JOIN pages p ON p.slug = ci.page_slug AND p.deleted_at IS NULL ORDER BY 1`)).rows.map(r => r.external_id);
    const older = async (id: string) => parseOlderCursor(await readCursor(e, id, olderStream(STREAM_TRANSCRIPTS)));

    it("loads them once a longer history is chosen, fetches nothing stored again and leaves the live cursor alone", async () => {
      const fake = holding([3, 60, 200, 300, 500]);
      const account = await connect(fake.fetch);
      await choose(account.id, { retention_days: 0 });
      await run(fake, account.id, T0);
      expect(await pages()).toEqual(["ff-d0003", "ff-d0060"]);

      await choose(account.id, { history_from: iso(365) });
      fake.requests.length = 0;
      const r = await run(fake, account.id, T0 + HOUR);
      expect(r).toMatchObject({ status: "success", counts: { deletions_seen: 0 } });
      expect(fetchedIds(fake)).toEqual(["ff-d0200", "ff-d0300"]);
      expect(await pages()).toEqual(["ff-d0003", "ff-d0060", "ff-d0200", "ff-d0300"]);
      // The plain form an older release reads: the window's end and nothing else.
      expect(await readCursor(e, account.id, STREAM_TRANSCRIPTS)).toBe(new Date(T0 + HOUR).toISOString());
      expect(await older(account.id)).toMatchObject({ covered: T0 - 365 * DAY, range: null });

      fake.requests.length = 0;
      await run(fake, account.id, T0 + 2 * HOUR);
      expect(ops(fake.requests)).toEqual(["FirefliesTranscripts"]);
    });

    it("honours a history chosen before the first sync in that same run: a longer one behind the usual window, a shorter one as it is", async () => {
      const fake = holding([3, 60, 200]);
      const account = await connect(fake.fetch);
      await choose(account.id, { retention_days: 0, history_from: iso(30) });
      fake.requests.length = 0;
      await run(fake, account.id, T0);
      expect(fake.requests[0]!.variables.fromDate).toBe(iso(30));
      expect(await pages()).toEqual(["ff-d0003"]);

      await e.query(`DELETE FROM connector_cursors WHERE account_id = $1`, [account.id]);
      await choose(account.id, { history_from: iso(365) });
      fake.requests.length = 0;
      await run(fake, account.id, T0 + HOUR);
      expect(fake.requests[0]!.variables.fromDate).toBe(new Date(T0 + HOUR - BACKFILL_DAYS * DAY).toISOString());
      expect(await pages()).toEqual(["ff-d0003", "ff-d0060", "ff-d0200"]);
    });

    it("goes on where a run stopped, over more than one listing page, and starts over from a place it cannot read", async () => {
      const ages = Array.from({ length: 60 }, (_, i) => 100 + i);
      const fake = holding([3, ...ages]);
      const account = await connect(fake.fetch);
      await choose(account.id, { retention_days: 0 });
      await run(fake, account.id, T0);
      await choose(account.id, { history_from: iso(365) });
      fake.requests.length = 0;
      const cap = { MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "25" };
      expect((await run(fake, account.id, T0 + HOUR, cap)).stop_reason).toBe("backfill_deferred");
      expect((await older(account.id))!.range).toEqual({ from: T0 - 365 * DAY, pos: "0:0:1" });
      expect(await pages()).toHaveLength(26);
      await e.query(`UPDATE connector_cursors SET cursor = replace(cursor, '0:0:1', 'nonsense') WHERE account_id = $1`, [account.id]);
      for (let i = 2; i < 6; i++) await run(fake, account.id, T0 + i * HOUR, cap);
      expect(await pages()).toHaveLength(61);
      expect(new Set(fetchedIds(fake)).size).toBe(fetchedIds(fake).length);
      expect((await older(account.id))!).toMatchObject({ covered: T0 - 365 * DAY, range: null });
    });

    it("leaves the key's day to new meetings: past the day's share an older load asks nothing until midnight UTC", async () => {
      const fake = holding([100, 101, 102]);
      const account = await connect(fake.fetch);
      await run(fake, account.id, T0);
      // What the day's earlier runs took, as the engine counts it on the account.
      await choose(account.id, { retention_days: 0, history_from: iso(365), backfill_today: { day: iso(0).slice(0, 10), items: OLDER_FETCHES_PER_DAY - 2 } });
      fake.requests.length = 0;
      await run(fake, account.id, T0 + HOUR);
      expect(fetchedIds(fake)).toEqual(["ff-d0100", "ff-d0101"]);
      fake.requests.length = 0;
      const spent = await run(fake, account.id, T0 + 2 * HOUR);
      expect(spent.error).toBeNull();
      expect(ops(fake.requests)).toEqual(["FirefliesTranscripts"]);
      await run(fake, account.id, T0 + 13 * HOUR);
      expect(await pages()).toEqual(["ff-d0100", "ff-d0101", "ff-d0102"]);
    });

    it("loads again what age deleted once meetings are kept longer", async () => {
      const fake = holding([3, 200]);
      const account = await connect(fake.fetch);
      await choose(account.id, { history_from: iso(365), retention_days: 0 });
      await run(fake, account.id, T0);
      expect(await pages()).toEqual(["ff-d0003", "ff-d0200"]);
      await choose(account.id, { retention_days: 100 });
      await run(fake, account.id, T0 + HOUR);
      expect(await pages()).toEqual(["ff-d0003"]);
      await choose(account.id, { retention_days: 0 });
      const r = await run(fake, account.id, T0 + 2 * HOUR);
      expect(r.counts.deletions_seen).toBe(0);
      expect(await pages()).toEqual(["ff-d0003", "ff-d0200"]);
    });

    it("keeps what it fetched when a transcript in the middle of a page cannot be read", async () => {
      const fake = holding([100, 101, 102]);
      let down = true;
      const flaky: FetchFn = (url, init) => down && String(init.body).includes("ff-d0101") ? Promise.resolve(new Response("{}", { status: 503 })) : fake.fetch(url, init);
      const account = await connect(fake.fetch);
      await choose(account.id, { retention_days: 0 });
      await run(fake, account.id, T0);
      await choose(account.id, { history_from: iso(365) });
      expect((await run({ fetch: flaky }, account.id, T0 + HOUR)).stop_reason).toBe("fetch_failed");
      expect(await pages()).toEqual(["ff-d0100"]);
      down = false;
      await run({ fetch: flaky }, account.id, T0 + 2 * HOUR);
      expect(await pages()).toEqual(["ff-d0100", "ff-d0101", "ff-d0102"]);
    });
  });

  it("disconnects an API-key account by dropping its sealed key", async () => {
    const fake = firefliesFetch({ user: () => "user" });
    const account = await connect(fake.fetch);
    const out = await disconnectAccount({ engine: e, kek, providers: providers(), fetch: fake.fetch, env: ENV }, account.id);
    expect(out).toEqual({ revoked: false, credentialKept: false });
    expect(await readCredential(e, kek, account.id)).toBeNull();
    expect((await getAccount(e, account.id))).toMatchObject({ status: "revoked", enabled: false });
  });
});
