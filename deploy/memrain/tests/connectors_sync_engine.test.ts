/**
 * The connector sync engine end to end on both engines, driven by a test
 * provider behind the real connector client and a FetchFn: items become
 * pages, per-stream cursors move only past settled items, an item failing
 * three runs is held, a source outage blames nobody, a mass delete waits for
 * the owner, caps stop the run before money or items run out, and a refused
 * credential pauses the account for a reconnect with its cursor kept.
 */
import { describe, expect, it, spyOn } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { appendPage, deletePage, getPage, putPage } from "../src/core/pages.ts";
import { splitOwnText } from "../src/core/own-text.ts";
import { EDITED_PAGE_REFUSAL } from "../src/core/file-extract.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import * as links from "../src/core/links.ts";
import * as cutText from "../src/core/cut-text.ts";
import * as pageIndex from "../src/core/page-index.ts";
import { pageSourcePath } from "../src/core/page-index.ts";
import { accountRef } from "../src/core/connectors/model.ts";
import { registerSource } from "../src/core/sources.ts";
import { BACKFILL_DONE_KEY } from "../src/core/connectors/backfill.ts";
import { ConnectorClient, type TokenSource } from "../src/core/connectors/client.ts";
import { checkConnectorHealth } from "../src/core/connectors/health.ts";
import {
  runConnectorSync,
  type SyncAccount,
  type RefetchResult,
  type SyncAdapter,
  type SyncDeps,
  type SyncItem,
} from "../src/core/connectors/sync-engine.ts";
import {
  confirmHeld,
  dueHeldItems,
  HOLD_RETRY_MAX,
  keepHeld,
  markUnseenMissing,
  readCursor,
  settledItemVersions,
  retryHeldItems,
  writeCursor,
} from "../src/core/connectors/sync-store.ts";
import { ReauthRequiredError } from "../src/core/connectors/types.ts";
import { getAccount, setAccountConfig, storeCredential } from "../src/core/connectors/accounts.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { toSyncAccount } from "../src/core/connectors/runtime.ts";
import { acquireWorkerLock } from "../src/core/jobs/worker-lock.ts";
import { logSpend } from "../src/core/budget.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { answerHeld } from "./helpers/held-deletes.ts";
import { fakeClock, replay, type Recorded } from "./github-recorded.ts";
import type { Storage } from "../src/core/storage.ts";

const ORIGIN = ["https://api", "provider", "test"].join(".");
const ACCOUNT_ID = "6d2f0c1a-3b4e-4f5a-8b6c-7d8e9f0a1b2c";
const SOURCE = "conn-test";
const STREAM = "items";
// Assembled at run time: a token shape must not sit in the source.
const TOKEN = ["live", "access", "token", "value"].join("-");
const ENV = { MEMRAIN_CONNECTORS_ENABLED: "1" };

type Wire = { id: string; v?: string; title?: string; body?: string; broken?: string; dk?: string; earlier?: string };
const wirePage = (items: Wire[], cursor: string | null, more = false, deleted: string[] = []): Recorded => ({
  status: 200,
  headers: { "content-type": "application/json" },
  body: { items, deleted, cursor, more },
});

/**
 * The test provider: `GET /v1/items?after=<cursor>` answers a page of items,
 * the ids deleted upstream, the checkpoint after the page and whether more
 * follow. An item with `broken` stands for one the adapter could not read.
 */
const adapter: SyncAdapter = {
  streams: () => [STREAM],
  async page({ client, cursor }) {
    const res = await client.get(`/v1/items${cursor === null ? "" : `?after=${encodeURIComponent(cursor)}`}`);
    if (res.class !== "ok") return { ok: false, response: res };
    const body = res.body as { items: Wire[]; deleted: string[]; cursor: string | null; more: boolean };
    const stored = (w: Wire) => ({ externalId: w.id, version: w.v ?? "1", slug: `test/acct/${w.id}`, type: "note", title: w.title ?? `Item ${w.id}`, body: w.body ?? `Body of ${w.id}.`, dedupeKey: w.dk ?? null });
    const items: SyncItem[] = body.items.map((w) => w.broken
      ? { externalId: w.id, version: w.v ?? "1", failure: { code: w.broken, message: `cannot read ${w.id}` } }
      : { ...stored(w), ...(w.earlier === undefined ? {} : { earlier: stored({ ...w, body: w.earlier }) }) });
    return { ok: true, items, deletions: body.deleted, checkpoint: body.cursor, done: !body.more };
  },
};

function account(over: Partial<SyncAccount> = {}): SyncAccount {
  return { id: ACCOUNT_ID, sourceId: SOURCE, provider: "test", enabled: true, status: "active", itemCapDaily: 5000, spendCapUsdDaily: 1, ...over };
}

interface Harness {
  deps: SyncDeps;
  reconnects: string[];
  deleted: string[];
  tokenCalls: number;
  urls: string[];
}

function harness(responses: Array<Recorded | Error>, opts: { tokenSource?: TokenSource; env?: Record<string, string>; deletes?: boolean } = {}): Harness {
  const clock = fakeClock();
  const fake = replay(responses);
  const h: Harness = { reconnects: [], deleted: [], tokenCalls: 0, urls: fake.urls, deps: undefined as unknown as SyncDeps };
  h.deps = {
    adapter,
    tokenSource: async () => {
      h.tokenCalls++;
      return opts.tokenSource ?? { token: async () => TOKEN, refresh: async () => TOKEN };
    },
    client: (_a, tokenSource) => new ConnectorClient({ origin: ORIGIN, tokenSource, fetch: fake.fetch, now: clock.now, sleep: clock.sleep, maxRetries: 0, maxWaitMs: 1_000 }),
    accounts: { markNeedsReconnect: async (id) => void h.reconnects.push(id) },
    ...(opts.deletes === false ? {} : { onUpstreamDelete: async (_s: Storage, item: { externalId: string }) => void h.deleted.push(item.externalId) }),
    embedFn: async (t: string) => deterministicEmbed(t),
    env: { ...ENV, ...opts.env },
    holder: "test-worker",
  };
  return h;
}

async function setup(storage: Storage): Promise<void> {
  await registerSource(storage.engine(), { id: SOURCE, kind: "other", pathPrefix: "test/acct/" });
  // Cursors, items and notices reference connector_accounts (migration 152).
  await storage.engine().query(
    `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label) VALUES ($1, $2, 'test', 'admin:operator', 'owner@example.test')`,
    [ACCOUNT_ID, SOURCE],
  );
}

/** The percentage rule without its floor, so a handful of deletions on a small account is a mass delete. */
const NO_FLOOR = { env: { MEMRAIN_CONNECTOR_MASS_DELETE_MIN: "1" } };

const itemRow = async (storage: Storage, id: string) => (await storage.engine().query<{ fail_count: number; held_reason: string | null; page_slug: string | null; deleted_upstream_at: string | null }>(
  `SELECT fail_count, held_reason, page_slug, deleted_upstream_at::text AS deleted_upstream_at FROM connector_items WHERE account_id = $1 AND external_id = $2`,
  [ACCOUNT_ID, id])).rows[0];
const openNotices = async (storage: Storage) => (await storage.engine().query<{ kind: string }>(
  `SELECT kind FROM connector_notices WHERE account_id = $1 AND resolved_at IS NULL ORDER BY kind`, [ACCOUNT_ID])).rows.map((r) => r.kind);

/** Two items held at version 2 with the cursor past them: one never stored, one stored at its older text. */
async function holdTwo(storage: Storage): Promise<void> {
  await runConnectorSync(storage, account(), harness([wirePage([{ id: "stale", v: "1", body: "Old text." }], "c0")]).deps);
  const bad = () => wirePage([{ id: "stale", v: "2", broken: "parse_error" }, { id: "missing", v: "2", broken: "parse_error" }], "c1");
  for (let i = 0; i < 3; i++) await runConnectorSync(storage, account(), harness([bad()]).deps);
  expect(await readCursor(storage.engine(), ACCOUNT_ID, STREAM)).toBe("c1");
  expect(await openNotices(storage)).toEqual(["items_held"]);
}

/** The harness with an adapter that answers a refetch by id, recording the ids asked for. */
function refetching(h: Harness, asked: string[], answer: NonNullable<SyncAdapter["refetch"]>): SyncDeps {
  return { ...h.deps, adapter: { ...adapter, refetch: (ctx) => { asked.push(ctx.externalId); return answer(ctx); } } };
}

/** The storage with `change` happening once, right before the run's first transaction or first statement matching `at`. */
function changedBeforeWrite(storage: Storage, change: () => Promise<unknown>, at = /INTO connector_cursors|SET deleted_upstream_at/): Storage {
  const real = storage.engine();
  let done = false;
  const once = async () => { if (!done) { done = true; await change(); } };
  const over = <T extends object>(target: T, own: Record<string, unknown>): T => new Proxy(target, {
    get: (t, k) => {
      if (typeof k === "string" && k in own) return own[k];
      const v = Reflect.get(t, k, t) as unknown;
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  const engine = over(real, {
    query: async (sql: string, params?: unknown[]) => {
      if (at.test(sql)) await once();
      return real.query(sql, params);
    },
    transaction: async (fn: Parameters<typeof real.transaction>[0]) => { await once(); return real.transaction(fn); },
  });
  return over(storage, { engine: () => engine });
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`connector sync engine (${name})`, () => {
  it("writes a test provider's items as pages, checkpoints each page, and re-runs for free", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const first = harness([
        wirePage([{ id: "a", body: `Mentions ${TOKEN} by accident.` }, { id: "b" }], "c1", true),
        wirePage([{ id: "c" }], "c2"),
      ]);
      const r = await runConnectorSync(db.storage, account(), first.deps);
      expect(r.status).toBe("success");
      expect(r.counts).toMatchObject({ items: 3, pages_written: 3, items_failed: 0 });
      expect(first.urls).toEqual([`${ORIGIN}/v1/items`, `${ORIGIN}/v1/items?after=c1`]);
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, STREAM)).toBe("c2");
      const a = await getPage(db.storage, "test/acct/a");
      expect(a?.markdown_body).toContain("Mentions");
      expect(a?.markdown_body).not.toContain(TOKEN);
      expect((await itemRow(db.storage, "c"))?.page_slug).toBe("test/acct/c");

      const again = harness([wirePage([{ id: "c" }], "c2")]);
      const r2 = await runConnectorSync(db.storage, account(), again.deps);
      expect(r2.status).toBe("success");
      expect(r2.counts).toMatchObject({ items: 1, pages_written: 0, pages_unchanged: 1 });
      expect(again.urls).toEqual([`${ORIGIN}/v1/items?after=c2`]);
    } finally { await db.close(); }
  });

  // Value: protects=an update that renders mail better must not write and embed a whole mailbox again for money.
  it("leaves an item as an earlier release rendered it until the item itself changes", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const long = Array.from({ length: 60 }, (_, i) => `Line ${i} of a long thread.`).join("\n\n");
      const old = { short: `Agreed. [source: a mail] The key is ghp_${"a1B2c3D4e5F6".repeat(3)}.`, long };
      const sync = async (v: string, items: Wire[]) => {
        const h = harness([wirePage(items.map((w) => ({ ...w, v })), v)]);
        let embedded = 0;
        h.deps.embedFn = async (t: string) => { embedded++; return deterministicEmbed(t); };
        h.deps.maxPartBytes = 700;
        const r = await runConnectorSync(db.storage, account(), h.deps);
        expect(r.status).toBe("success");
        return { written: r.counts.pages_written, embedded };
      };
      const versions = async () => (await db.storage.engine().query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM page_versions`)).rows[0]!.n;
      expect((await sync("1", [{ id: "short", body: old.short }, { id: "long", body: old.long }])).written).toBeGreaterThan(3);
      const before = await versions();
      // A label or a read mark: the version is new, the mail is not.
      const better = [
        { id: "short", body: "Agreed.\n\n4,000 is fine.", earlier: old.short },
        { id: "long", body: `${old.long}\n\nAn answer under the quote.`, earlier: old.long },
      ];
      expect(await sync("2", better)).toEqual({ written: 0, embedded: 0 });
      expect(await versions()).toBe(before);
      // A note of the reader's changes nothing about that.
      await appendPage(db.storage, { slug: "test/acct/short", content: "\nAsk Bob about this.", source_id: SOURCE, written_by: "me" });
      expect((await sync("3", better)).written).toBe(0);
      // A new message: the whole item is rendered anew, and the note stays.
      const grown = await sync("4", [{ id: "short", body: "Agreed.\n\n4,000 is fine.\n\nNew mail.", earlier: `${old.short}\n\nNew mail.` }]);
      expect(grown.written).toBe(1);
      const page = (await getPage(db.storage, "test/acct/short"))!.markdown_body;
      expect(page).toContain("4,000 is fine.");
      expect(page).toContain("Ask Bob about this.");
    } finally { await db.close(); }
  });

  it("keeps a retention hold on an item listed again unchanged, and drops it when the item changes", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      await runConnectorSync(db.storage, account(), harness([wirePage([{ id: "a" }, { id: "b" }], "c1")]).deps);
      await db.storage.engine().query(`UPDATE connector_items SET held_reason = 'retention_kept' WHERE account_id = $1`, [ACCOUNT_ID]);

      const again = await runConnectorSync(db.storage, account(), harness([wirePage([{ id: "a" }, { id: "b", v: "2", body: "Edited upstream." }], "c2")]).deps);
      expect(again.counts).toMatchObject({ pages_unchanged: 1, pages_written: 1, items_skipped_held: 0 });
      expect((await itemRow(db.storage, "a"))?.held_reason).toBe("retention_kept");
      expect((await itemRow(db.storage, "b"))?.held_reason).toBeNull();
      // A retention hold is not an item failing: no held-items notice.
      expect(await openNotices(db.storage)).toEqual([]);
      // Missing from a full relisting, a kept item waits for the provider's answer like any other.
      expect(await markUnseenMissing(db.storage.engine(), ACCOUNT_ID, "a", new Date(Date.now() + 3_600_000), new Date())).toBe(1);
      expect((await itemRow(db.storage, "a"))?.held_reason).toBe("mass_delete");
    } finally { await db.close(); }
  });

  it("never writes over a page retention detached for a person's edit, and skips refetching retention-held items", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const e = db.storage.engine();
      await runConnectorSync(db.storage, account(), harness([wirePage([{ id: "a" }, { id: "b" }], "c1")]).deps);
      await e.query(`UPDATE pages SET markdown_body = 'Kept by hand.', compiled_truth = compiled_truth || '{"origin":"connector_detached"}'::jsonb WHERE slug = 'test/acct/a'`);

      const r = await runConnectorSync(db.storage, account(), harness([wirePage([{ id: "a", v: "2", body: "Changed upstream." }], "c2")]).deps);
      expect(r.status).toBe("success");
      expect(r.counts.pages_written).toBe(0);
      expect((await getPage(db.storage, "test/acct/a"))?.markdown_body).toBe("Kept by hand.");
      expect((await itemRow(db.storage, "a"))).toMatchObject({ fail_count: 0, held_reason: null });

      // An adapter that skips unchanged items must still skip one under a retention hold.
      await e.query(`UPDATE connector_items SET held_reason = 'retention_held' WHERE account_id = $1 AND external_id = 'b'`, [ACCOUNT_ID]);
      expect((await settledItemVersions(e, ACCOUNT_ID, ["b"])).get("b")).toBe("1");
    } finally { await db.close(); }
  });

  it("keeps the cursor at the last settled page when a later page fails", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const h = harness([
        wirePage([{ id: "a" }], "c1", true),
        { status: 429, headers: { "retry-after": "3600" }, body: {} },
      ]);
      const r = await runConnectorSync(db.storage, account(), h.deps);
      expect(r.status).toBe("partial");
      expect(r.error_class).toBe("rate_limited");
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, STREAM)).toBe("c1");
    } finally { await db.close(); }
  });

  it("holds an item that fails three runs in a row so the cursor can pass it", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const page = () => wirePage([{ id: "ok1" }, { id: "bad", broken: "parse_error" }], "c1");
      for (const run of [1, 2]) {
        const r = await runConnectorSync(db.storage, account(), harness([page()]).deps);
        expect(r.status).toBe("partial");
        expect(await readCursor(db.storage.engine(), ACCOUNT_ID, STREAM)).toBeNull();
        expect(Number((await itemRow(db.storage, "bad"))?.fail_count)).toBe(run);
      }
      const third = await runConnectorSync(db.storage, account(), harness([page()]).deps);
      expect(third.counts.items_held).toBe(1);
      expect(third.status).toBe("success");
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, STREAM)).toBe("c1");
      expect((await itemRow(db.storage, "bad"))?.held_reason).toBe("parse_error");
      expect(await openNotices(db.storage)).toEqual(["items_held"]);
      expect((await checkConnectorHealth(db.storage.engine())).detail).toContain("held");

      // Still inside its back-off: the held item is skipped, not retried.
      const fourth = await runConnectorSync(db.storage, account(), harness([wirePage([{ id: "bad", broken: "parse_error" }], "c2")]).deps);
      expect(fourth.counts.items_skipped_held).toBe(1);
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, STREAM)).toBe("c2");
    } finally { await db.close(); }
  });

  // Value: protects=settings saved while a run is going (a calendar unticked, a folder left out, sync switched off) end
  // it before it writes what it read under the old ones, for a refetched item and for a listing page, and the next run
  // goes on; fails_when=only the status is read again; why_new=the test above changes the status alone.
  it("ends the run when the account's settings change or its sync is switched off while it reads", async () => {
    for (const { change, reason } of [
      { change: `config = config || '{"calendars": ["other"]}'::jsonb`, reason: "settings_changed" },
      { change: `services = ARRAY['other']`, reason: "settings_changed" },
      { change: `enabled = FALSE`, reason: "account_disabled" },
    ]) {
      const db = await open();
      try {
        await setup(db.storage);
        const e = db.storage.engine();
        await e.query(`UPDATE connector_accounts SET enabled = TRUE WHERE id = $1`, [ACCOUNT_ID]);
        await holdTwo(db.storage);
        await retryHeldItems(e, ACCOUNT_ID);
        const asked: string[] = [];
        let save = async () => void await e.query(`UPDATE connector_accounts SET ${change} WHERE id = $1`, [ACCOUNT_ID]);
        const h = harness([wirePage([], "c2")]);
        const deps = refetching(h, asked, async ({ externalId, version }) => {
          await save();
          return { kind: "item", item: { externalId, version: version!, slug: `test/acct/${externalId}`, type: "note", title: "T", body: "New text." } };
        });
        const r = await runConnectorSync(db.storage, account(), deps);
        expect(r.stop_reason).toBe(reason as typeof r.stop_reason);
        expect(asked).toEqual(["missing"]);
        expect(h.urls).toEqual([]);
        expect(await getPage(db.storage, "test/acct/missing")).toBeNull();
        expect((await itemRow(db.storage, "missing"))?.held_reason).toBe("parse_error");

        // Under the saved settings the next run reads both.
        save = async () => {};
        await runConnectorSync(db.storage, account(), deps);
        expect(asked).toEqual(["missing", "missing", "stale"]);
        expect(await readCursor(e, ACCOUNT_ID, STREAM)).toBe("c2");

        await e.query(`UPDATE connector_accounts SET enabled = TRUE, services = '{}', config = '{}'::jsonb WHERE id = $1`, [ACCOUNT_ID]);
        const listing: SyncAdapter = { streams: () => [STREAM], page: async () => {
          await e.query(`UPDATE connector_accounts SET ${change} WHERE id = $1`, [ACCOUNT_ID]);
          return { ok: true, items: [{ externalId: "p", version: "1", slug: "test/acct/p", type: "note", title: "P", body: "Never written." }], deletions: ["stale"], checkpoint: "c3", done: true };
        } };
        const listed = await runConnectorSync(db.storage, account(), { ...h.deps, adapter: listing });
        expect(listed.stop_reason).toBe(reason as typeof r.stop_reason);
        expect(await getPage(db.storage, "test/acct/p")).toBeNull();
        expect((await itemRow(db.storage, "stale"))?.deleted_upstream_at).toBeNull();
        expect(await readCursor(e, ACCOUNT_ID, STREAM)).toBe("c2");
        expect(h.deleted).toEqual([]);
      } finally { await db.close(); }
    }
  });

  // Value: protects=a run whose settings were saved between loading the account and starting reads nothing under the old
  // ones; fails_when=the first look at the row is taken as the run's own settings.
  it("does not start on settings older than the account's row", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const e = db.storage.engine();
      await e.query(`UPDATE connector_accounts SET enabled = TRUE WHERE id = $1`, [ACCOUNT_ID]);
      const loaded = toSyncAccount((await getAccount(e, ACCOUNT_ID))!);
      await setAccountConfig(e, ACCOUNT_ID, { calendars: ["other"] });
      const h = harness([wirePage([{ id: "a" }], "c1")]);
      expect((await runConnectorSync(db.storage, loaded, h.deps)).stop_reason).toBe("settings_changed");
      expect(h.urls).toEqual([]);
      // What a run stores about its own progress is no change of settings.
      const fresh = toSyncAccount((await getAccount(e, ACCOUNT_ID))!);
      expect((await runConnectorSync(db.storage, fresh, h.deps)).status).toBe("success");
      expect((await getAccount(e, ACCOUNT_ID))!.config).toHaveProperty("backfill_done");
    } finally { await db.close(); }
  });

  // Value: protects=a run that lost its lock or was cancelled while the provider answered records nothing of that answer:
  // no deletion, no release, no cursor, no retention sweep; fails_when=only the item loop looks at the lock, which a page
  // of deletions alone never enters; why_new=the lock test above sends an item.
  it("records nothing of a provider's answer once its lock is gone or its job was cancelled", async () => {
    for (const reason of ["lock_lost", "cancelled"] as const) {
      const db = await open();
      try {
        await setup(db.storage);
        const e = db.storage.engine();
        await holdTwo(db.storage);
        await runConnectorSync(db.storage, account(), harness([wirePage([{ id: "live" }], "c2")]).deps);
        const abort = new AbortController();
        const lose = async () => {
          if (reason === "cancelled") abort.abort(new Error("job timed out"));
          else await e.query(`UPDATE worker_lock SET holder = 'thief' WHERE id = $1`, [`connector-sync:${ACCOUNT_ID}`]);
        };
        let swept = 0;
        const h = harness([]);
        const base = { ...h.deps, ...(reason === "cancelled" ? { signal: abort.signal } : {}), sweepRetention: async () => { swept++; return 0; } };
        const paging: SyncAdapter = { streams: () => [STREAM], page: async () => { await lose(); return { ok: true, items: [], deletions: ["live"], cleared: ["stale"], checkpoint: "c3", done: true }; } };
        expect((await runConnectorSync(db.storage, account(), { ...base, adapter: paging })).stop_reason).toBe(reason);
        expect((await itemRow(db.storage, "live"))?.deleted_upstream_at).toBeNull();
        expect((await itemRow(db.storage, "stale"))?.held_reason).toBe("parse_error");
        expect(await readCursor(e, ACCOUNT_ID, STREAM)).toBe("c2");

        await e.query(`DELETE FROM worker_lock WHERE id = $1`, [`connector-sync:${ACCOUNT_ID}`]);
        await retryHeldItems(e, ACCOUNT_ID);
        const again = new AbortController();
        const asked: string[] = [];
        const deps = refetching(h, asked, async () => {
          if (reason === "cancelled") again.abort(new Error("job timed out"));
          else await lose();
          return { kind: "deleted" };
        });
        const r = await runConnectorSync(db.storage, account(), { ...deps, ...(reason === "cancelled" ? { signal: again.signal } : {}), sweepRetention: base.sweepRetention });
        expect(r.stop_reason).toBe(reason);
        expect(asked).toEqual(["missing"]);
        expect((await itemRow(db.storage, "missing"))).toMatchObject({ held_reason: "parse_error", deleted_upstream_at: null });
        expect(h.deleted).toEqual([]);
        expect(swept).toBe(0);
      } finally { await db.close(); }
    }
  });

  // Value: protects=an item whose linking fails every run, whatever the error, is held after three runs so later items
  // go on, and is linked once the cause is gone; fails_when=the settle before the linking drops the count (the cursor
  // never moves again) or an unexpected error ends the run; why_new=enrichment failures had no test past one run.
  it("counts an item whose enrichment keeps failing towards its hold, and links it when it works again", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const e = db.storage.engine();
      const enrich = { kind: "mail" as const, occurredAt: null, participants: [], bulk: false } as unknown as NonNullable<Extract<SyncItem, { body: string }>["enrich"]>;
      const linked: string[] = [];
      let broken = true;
      const item = (id: string): SyncItem => ({ externalId: id, version: "1", slug: `test/acct/${id}`, type: "note", title: id, body: id, enrich });
      const deps = (): SyncDeps => ({
        ...harness([]).deps,
        adapter: { streams: () => [STREAM], page: async ({ cursor }) => ({ ok: true, items: cursor === null ? [item("bad"), item("good")] : [], checkpoint: "c1", done: true }),
          refetch: async ({ externalId }) => ({ kind: "item", item: item(externalId) }) },
        onItemWritten: async (_s, it) => {
          if (it.externalId === "bad" && broken) throw new TypeError("boom");
          linked.push(it.externalId);
        },
      });
      for (const run of [1, 2]) {
        expect((await runConnectorSync(db.storage, account(), deps())).stop_reason).toBe("items_failed");
        expect(Number((await itemRow(db.storage, "bad"))?.fail_count)).toBe(run);
        expect(await readCursor(e, ACCOUNT_ID, STREAM)).toBeNull();
      }
      const third = await runConnectorSync(db.storage, account(), deps());
      expect(third.counts.items_held).toBe(1);
      expect(await readCursor(e, ACCOUNT_ID, STREAM)).toBe("c1");
      expect(await itemRow(db.storage, "bad")).toMatchObject({ held_reason: "enrich_failed", page_slug: "test/acct/bad" });
      expect(await openNotices(db.storage)).toEqual(["items_held"]);
      // Linked once, not again on every run that reads its page.
      expect(linked).toEqual(["good"]);

      await retryHeldItems(e, ACCOUNT_ID);
      await runConnectorSync(db.storage, account(), deps());
      expect((await itemRow(db.storage, "bad"))?.held_reason).toBe("enrich_failed");
      broken = false;
      await retryHeldItems(e, ACCOUNT_ID);
      await runConnectorSync(db.storage, account(), deps());
      expect(linked).toEqual(["good", "bad"]);
      expect(await itemRow(db.storage, "bad")).toMatchObject({ fail_count: 0, held_reason: null });
      expect(await openNotices(db.storage)).toEqual([]);
    } finally { await db.close(); }
  });

  it("treats most items failing the same way as a source outage and counts no item failures", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const items: Wire[] = [
        ...["f1", "f2", "f3", "f4", "f5"].map((id) => ({ id, broken: "upstream_500" })),
        { id: "g1" }, { id: "g2" }, { id: "g3" },
      ];
      const r = await runConnectorSync(db.storage, account(), harness([wirePage(items, "c1")]).deps);
      expect(r.status).toBe("partial");
      expect(r.stop_reason).toBe("source_outage");
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, STREAM)).toBeNull();
      expect(Number((await itemRow(db.storage, "f1"))?.fail_count ?? 0)).toBe(0);
    } finally { await db.close(); }
  });

  it("holds a mass delete for the owner and applies a small one item by item", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const ids = Array.from({ length: 30 }, (_, i) => `i${i}`);
      await runConnectorSync(db.storage, account(), harness([wirePage(ids.map((id) => ({ id })), "c1")]).deps);

      const small = harness([wirePage([], "c2", false, ["i0"])]);
      const r1 = await runConnectorSync(db.storage, account(), small.deps);
      expect(small.deleted).toEqual(["i0"]);
      expect(r1.counts.deletions_applied).toBe(1);
      expect((await itemRow(db.storage, "i0"))?.deleted_upstream_at).not.toBeNull();

      // 5 of the 29 live items is over 5%: nothing is deleted, the owner is asked.
      const mass = harness([wirePage([], "c3", false, ["i1", "i2", "i3", "i4", "i5"])], NO_FLOOR);
      const r2 = await runConnectorSync(db.storage, account(), mass.deps);
      expect(mass.deleted).toEqual([]);
      expect(r2.counts.deletions_held).toBe(5);
      expect((await itemRow(db.storage, "i1"))?.held_reason).toBe("mass_delete");
      expect(await openNotices(db.storage)).toEqual(["mass_delete_held"]);
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, STREAM)).toBe("c3");
      expect(await getPage(db.storage, "test/acct/i1")).not.toBeNull();
    } finally { await db.close(); }
  });

  it("applies a held mass delete once the owner confirms it, and keeps the pages when the owner refuses", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const ids = Array.from({ length: 10 }, (_, i) => `i${i}`);
      await runConnectorSync(db.storage, account(), harness([wirePage(ids.map((id) => ({ id })), "c1")]).deps);
      await runConnectorSync(db.storage, account(), harness([wirePage([], "c2", false, ["i0", "i1", "i2"])], NO_FLOOR).deps);
      expect((await itemRow(db.storage, "i0"))?.held_reason).toBe("mass_delete");

      expect(await answerHeld(db.storage.engine(), ACCOUNT_ID, confirmHeld)).toBe(3);
      expect(await openNotices(db.storage)).toEqual([]);
      const confirmed = harness([wirePage([], "c3")]);
      const r = await runConnectorSync(db.storage, account(), confirmed.deps);
      expect(confirmed.deleted).toEqual(["i0", "i1", "i2"]);
      expect(r.counts.deletions_applied).toBe(3);
      expect((await itemRow(db.storage, "i0"))?.held_reason).toBeNull();

      await runConnectorSync(db.storage, account(), harness([wirePage([], "c4", false, ["i3", "i4"])], NO_FLOOR).deps);
      expect(await answerHeld(db.storage.engine(), ACCOUNT_ID, keepHeld)).toBe(2);
      // Kept: its deletion stands, so that no relisting marks it again.
      expect((await itemRow(db.storage, "i3"))?.deleted_upstream_at).not.toBeNull();
      expect(await openNotices(db.storage)).toEqual([]);
      const after = harness([wirePage([], "c5")]);
      await runConnectorSync(db.storage, account(), after.deps);
      expect(after.deleted).toEqual([]);
    } finally { await db.close(); }
  });

  it("keeps an upstream deletion pending while no deletion handler is wired", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      await runConnectorSync(db.storage, account(), harness([wirePage(Array.from({ length: 30 }, (_, i) => ({ id: `i${i}` })), "c1")]).deps);
      const unwired = harness([wirePage([], "c2", false, ["i0"])], { deletes: false });
      const r = await runConnectorSync(db.storage, account(), unwired.deps);
      expect(r.counts.deletions_applied).toBe(0);
      expect((await itemRow(db.storage, "i0"))?.held_reason).toBe("delete_pending");

      const wired = harness([wirePage([], "c3")]);
      await runConnectorSync(db.storage, account(), wired.deps);
      expect(wired.deleted).toEqual(["i0"]);
      expect((await itemRow(db.storage, "i0"))?.held_reason).toBeNull();
    } finally { await db.close(); }
  });

  it("never hands over a page another live item still shares", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const many = Array.from({ length: 40 }, (_, i) => ({ id: `x${i}` }));
      await runConnectorSync(db.storage, account(), harness([wirePage([{ id: "a", dk: "thread-1" }, { id: "b", dk: "thread-1" }, ...many], "c1")]).deps);
      expect((await itemRow(db.storage, "b"))?.page_slug).toBe("test/acct/a");

      const first = harness([wirePage([], "c2", false, ["a"])]);
      await runConnectorSync(db.storage, account(), first.deps);
      expect(first.deleted).toEqual([]);
      expect((await itemRow(db.storage, "a"))?.held_reason).toBeNull();

      const second = harness([wirePage([], "c3", false, ["b"])]);
      await runConnectorSync(db.storage, account(), second.deps);
      expect(second.deleted).toEqual(["b"]);
    } finally { await db.close(); }
  });

  it("keeps the cursor before a page whose mirror into search failed, and mirrors it on the next run", async () => {
    const db = await open();
    const spy = spyOn(pageIndex, "mirrorPage");
    try {
      await setup(db.storage);
      spy.mockResolvedValueOnce(false);
      const r1 = await runConnectorSync(db.storage, account(), harness([wirePage([{ id: "m" }], "c1")]).deps);
      expect(r1.counts.mirror_failures).toBe(1);
      expect(r1.status).toBe("partial");
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, STREAM)).toBeNull();
      expect(spy).toHaveBeenCalledTimes(1);

      // The cursor did not move, so the provider hands the item back; the
      // page is unchanged by now, and is mirrored anyway.
      const r2 = await runConnectorSync(db.storage, account(), harness([wirePage([{ id: "m" }], "c1")]).deps);
      expect(r2.status).toBe("success");
      expect(spy).toHaveBeenCalledTimes(2);
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, STREAM)).toBe("c1");
      await runConnectorSync(db.storage, account(), harness([wirePage([{ id: "m" }], "c1")]).deps);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
      await db.close();
    }
  });

  it("lets only one of two concurrent runs through even when both name the same worker", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const deps = () => harness([wirePage([{ id: "a" }], "c1"), wirePage([{ id: "a" }], "c1")]).deps;
      const [x, y] = await Promise.all([runConnectorSync(db.storage, account(), deps()), runConnectorSync(db.storage, account(), deps())]);
      expect([x.stop_reason, y.stop_reason].filter((s) => s === "locked")).toHaveLength(1);
    } finally { await db.close(); }
  });

  it("lets only one of two concurrent runs of an account in one process through", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const deps = () => {
        const { holder: _holder, ...rest } = harness([wirePage([{ id: "a" }], "c1"), wirePage([{ id: "a" }], "c1")]).deps;
        return rest;
      };
      const [x, y] = await Promise.all([runConnectorSync(db.storage, account(), deps()), runConnectorSync(db.storage, account(), deps())]);
      expect([x.stop_reason, y.stop_reason].filter((s) => s === "locked")).toHaveLength(1);
    } finally { await db.close(); }
  });

  it("updates an item the provider gives no version for when its text changes", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const unversioned = (body: string): SyncAdapter => ({
        streams: () => [STREAM],
        page: async () => ({ ok: true, items: [{ externalId: "u", version: null, slug: "test/acct/u", type: "note", title: "U", body }], checkpoint: "c1", done: true }),
      });
      await runConnectorSync(db.storage, account(), { ...harness([]).deps, adapter: unversioned("First text.") });
      const r = await runConnectorSync(db.storage, account(), { ...harness([]).deps, adapter: unversioned("Second text.") });
      expect(r.counts.pages_written).toBe(1);
      expect((await getPage(db.storage, "test/acct/u"))?.markdown_body).toContain("Second text.");
    } finally { await db.close(); }
  });

  it("soft-deletes the parts a shrunken item no longer has, dropping their search documents, chunks and embeddings", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const label = "owner@example.test";
      await registerSource(e, { id: "conn-meet", kind: "meeting", pathPrefix: "test/acct/" });
      await e.query(
        `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label) VALUES ($1, 'conn-meet', 'test', 'admin:operator', $2)`,
        [ACCOUNT_ID, label],
      );
      const truth = { origin: "connector", trust: "untrusted", account: accountRef(label, "test") };
      const long = (version: string, body: string): SyncAdapter => ({
        streams: () => [STREAM],
        page: async () => ({ ok: true, items: [{ externalId: "m", version, slug: "test/acct/m", type: "note", title: "M", body, truth }], checkpoint: "c1", done: true }),
      });
      const line = (i: number) => `Line ${i} of a meeting that goes on for quite a while.\n\n`;
      const acct = account({ sourceId: "conn-meet", accountLabel: label });
      const deps = { ...harness([]).deps, maxPartBytes: 200 };
      await runConnectorSync(db.storage, acct, { ...deps, adapter: long("1", Array.from({ length: 12 }, (_, i) => line(i)).join("")) });
      const parts = async () => (await e.query<{ slug: string }>(
        `SELECT slug FROM pages WHERE compiled_truth->>'part_of' = 'test/acct/m' AND deleted_at IS NULL ORDER BY slug`)).rows.map(r => r.slug);
      const before = await parts();
      expect(before.length).toBeGreaterThan(3);
      const docsOf = (slugs: string[]) => e.query<{ id: string }>(
        `SELECT id FROM documents WHERE source_path = ANY($1::text[])`, [slugs.map(s => pageSourcePath(s, "conn-meet"))]);
      const stale = before.slice(2);
      const staleDocs = (await docsOf(stale)).rows.map(r => r.id);
      expect(staleDocs.length).toBe(stale.length);

      // Another account's page claiming to be a part of this item is not this account's to delete.
      await putPage(db.storage, {
        slug: "test/acct/m/part-099", title: "Not ours", markdown_body: "Another account's text.", source_id: "conn-meet",
        compiled_truth: { origin: "connector", account: accountRef("someone@example.test", "test"), part_of: "test/acct/m" },
      });

      const r = await runConnectorSync(db.storage, acct, { ...deps, adapter: long("2", Array.from({ length: 4 }, (_, i) => line(i)).join("")) });
      expect(r.status).toBe("success");
      expect((await getPage(db.storage, "test/acct/m/part-099"))?.markdown_body).toContain("Another account's text.");
      await e.query(`DELETE FROM pages WHERE slug = 'test/acct/m/part-099'`);
      const after = await parts();
      expect(after).toEqual(before.slice(0, after.length));
      expect(after.length).toBeLessThan(before.length);
      const gone = before.filter(s => !after.includes(s));
      // Soft-deleted, as an upstream deletion leaves a page: restorable until the purge.
      expect(await e.query(`SELECT slug FROM pages WHERE slug = ANY($1::text[]) AND deleted_at IS NULL`, [gone]).then(q => q.rows)).toEqual([]);
      expect(await e.query(`SELECT slug FROM pages WHERE slug = ANY($1::text[]) AND deleted_at IS NOT NULL`, [gone]).then(q => q.rows)).toHaveLength(gone.length);
      expect((await docsOf(gone)).rows).toEqual([]);
      const chunkCount = await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM chunks WHERE document_id = ANY($1::text[])`, [staleDocs]);
      expect(Number(chunkCount.rows[0]!.n)).toBe(0);
      const embedCount = await e.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM embeddings WHERE chunk_id IN (SELECT id FROM chunks WHERE document_id = ANY($1::text[]))`, [staleDocs]);
      expect(Number(embedCount.rows[0]!.n)).toBe(0);
      const parent = await getPage(db.storage, "test/acct/m");
      for (const s of gone) expect(parent?.markdown_body).not.toContain(s);

      // The parts come back; a person edits one, and an app copies the header of another onto a page of its own.
      const whole = Array.from({ length: 12 }, (_, i) => line(i)).join("");
      await runConnectorSync(db.storage, acct, { ...deps, adapter: long("3", whole) });
      expect(await parts()).toEqual(before);
      const [edited, copied] = gone as [string, string];
      const header = (await getPage(db.storage, edited))!.compiled_truth as Record<string, unknown>;
      await putPage(db.storage, { slug: edited, markdown_body: "Edited by hand.", compiled_truth: header, source_id: "conn-meet", written_by: "person" });
      await deletePage(db.storage, copied, "person", "conn-meet");
      await putPage(db.storage, { slug: copied, markdown_body: "Another page.", compiled_truth: { ...header, part: 4 }, source_id: "conn-meet", written_by: "app" });
      await runConnectorSync(db.storage, acct, { ...deps, adapter: long("4", Array.from({ length: 4 }, (_, i) => line(i)).join("")) });
      expect(await parts()).toEqual([...after, edited, copied].sort());
      expect((await getPage(db.storage, edited))?.markdown_body).toBe("Edited by hand.");
      expect((await getPage(db.storage, copied))?.markdown_body).toBe("Another page.");
      await e.query(`DELETE FROM pages WHERE slug = ANY($1::text[])`, [[edited, copied]]);

      // Shrunk below one part: the item is a single page and no part is left.
      await runConnectorSync(db.storage, acct, { ...deps, adapter: long("5", "Short now.") });
      expect(await parts()).toEqual([]);
      expect((await getPage(db.storage, "test/acct/m"))?.markdown_body).toContain("Short now.");
    } finally { await db.close(); }
  });

  // Value: protects=a long document whose new version has a blank stretch as long as a part; fails_when=the blank part is
  // refused and the page stays a mix of the old and the new text, or a document that came back wholly blank wipes it.
  it("writes a blank part of a document with text, and never a document that is blank as a whole", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const e = db.storage.engine();
      const doc = (version: string, body: string): SyncAdapter => ({
        streams: () => [STREAM],
        page: async () => ({ ok: true, items: [{ externalId: "m", version, slug: "test/acct/m", type: "note", title: "M", body, truth: { origin: "connector" } }], checkpoint: "c1", done: true }),
      });
      const deps = { ...harness([]).deps, maxPartBytes: 64 };
      const sync = (version: string, body: string) => runConnectorSync(db.storage, account(), { ...deps, adapter: doc(version, body) });
      const text = async () => (await e.query<{ markdown_body: string }>(
        `SELECT markdown_body FROM pages WHERE compiled_truth->>'part_of' = 'test/acct/m' AND deleted_at IS NULL ORDER BY slug`)).rows.map(r => r.markdown_body).join("");
      const first = `${"a".repeat(64)}${"b".repeat(64)}old tail`;
      expect((await sync("1", first)).status).toBe("success");
      expect(await text()).toBe(first);

      const second = `${"c".repeat(64)}${"\n".repeat(64)}${"d".repeat(64)}`;
      expect((await sync("2", second)).status).toBe("success");
      expect(await text()).toBe(second);

      const contents = (await getPage(db.storage, "test/acct/m"))?.markdown_body;
      for (const blank of [" ", " ".repeat(200)]) {
        expect((await sync(`blank-${blank.length}`, blank)).counts.items_failed).toBe(1);
        expect((await getPage(db.storage, "test/acct/m"))?.markdown_body).toBe(contents!);
        expect(await text()).toBe(second);
      }
    } finally { await db.close(); }
  });

  // Value: protects=a complete text a person saves while a cut one is being imported; fails_when=the cut text is judged before
  // the write's own transaction, so the save fits between the two; why_new=only a text stored before the check was tested.
  it("never writes a cut text over a complete one saved during its check, as one page or in parts", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const full = "The complete text a person saved. ".repeat(40);
      const check = cutText.assertImportFits;
      for (const [id, maxPartBytes] of [["whole", 4096], ["split", 64]] as const) {
        const slug = `test/acct/${id}`;
        let checked!: () => void;
        // Waits outside the import, as another request does.
        const saved = new Promise<void>((go) => { checked = go; }).then(() => putPage(db.storage, { slug, title: "Doc", markdown_body: full, source_id: SOURCE, written_by: "operator" }));
        const spy = spyOn(cutText, "assertImportFits").mockImplementation(async (...args) => {
          await check(...args);
          checked();
          await Promise.race([saved, Bun.sleep(300)]);
        });
        const cut = (version: string): SyncAdapter => ({
          streams: () => [STREAM],
          page: async () => ({ ok: true, items: [{ externalId: id, version, slug, type: "connector-file", title: "Doc", body: "only the first part ".repeat(10), truth: { truncated: true } }], checkpoint: "c1", done: true }),
        });
        const sync = (version: string) => runConnectorSync(db.storage, account(), { ...harness([]).deps, maxPartBytes, adapter: cut(version) });
        try { await sync("1"); } finally { spy.mockRestore(); }
        await saved;
        expect((await getPage(db.storage, slug))?.markdown_body).toBe(full);
        // The next cut version meets the complete text, also where parts of the first one are still there.
        expect((await sync("2")).counts.items_failed).toBe(1);
        expect((await getPage(db.storage, slug))?.markdown_body).toBe(full);
      }
    } finally { await db.close(); }
  });

  // Value: protects=a page a person keeps at an address a long document would give one of its parts; fails_when=an import, cut or
  // complete, writes its part over that page, or writes half of itself before it stops; why_new=no test put a page there first.
  it("never writes a part of a document over a page that is not its own, and says which page is in the way", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const own = "A note a person keeps here.";
      const doc = (slug: string, version: string, body: string, truncated: boolean): SyncAdapter => ({
        streams: () => [STREAM],
        page: async () => ({ ok: true, items: [{ externalId: slug, version, slug, type: "connector-file", title: "Doc", body, truth: truncated ? { truncated: true } : {} }], checkpoint: `c${version}`, done: true }),
      });
      const text = (word: string) => `${word} `.repeat(30);
      for (const truncated of [true, false]) {
        const slug = `test/acct/doc-${truncated}`;
        const taken = `${slug}/part-002`;
        const sync = (version: string, word: string) => runConnectorSync(db.storage, account(), { ...harness([]).deps, maxPartBytes: 64, adapter: doc(slug, version, text(word), truncated) });
        await putPage(db.storage, { slug: taken, title: "Note", markdown_body: own, source_id: SOURCE, written_by: "operator" });
        // Held at once, so the listing goes on; nothing of the document is there yet.
        expect((await sync("1", "one")).counts).toMatchObject({ items_failed: 1, items_held: 1 });
        expect((await getPage(db.storage, taken))?.markdown_body).toBe(own);
        expect(await getPage(db.storage, `${slug}/part-001`)).toBeNull();
        expect(await getPage(db.storage, slug)).toBeNull();
        const held = await db.storage.engine().query<{ last_error: string }>(`SELECT last_error FROM connector_items WHERE external_id = $1`, [slug]);
        expect(held.rows[0]!.last_error).toStartWith(`Another page is saved at “${taken}”`);
        // The page is out of the way: the document is read again, and from then on that part is its own, also after a person
        // edited it. A document stored only in part waits then, but not for the address.
        await deletePage(db.storage, taken, "operator", SOURCE);
        expect((await sync("2", "two")).counts).toMatchObject({ items_failed: 0 });
        expect((await getPage(db.storage, taken))?.markdown_body).toContain("two");
        await putPage(db.storage, { slug: taken, markdown_body: "edited by hand", compiled_truth: {}, source_id: SOURCE, written_by: "operator" });
        expect((await sync("3", truncated ? "three" : "3")).counts).toMatchObject({ items_failed: truncated ? 1 : 0 });
        if (truncated) expect((await db.storage.engine().query(`SELECT last_error FROM connector_items WHERE external_id = $1`, [slug])).rows).toEqual([{ last_error: `${EDITED_PAGE_REFUSAL} The page is “${taken}”.` }]);
      }
    } finally { await db.close(); }
  });

  // Value: protects=what a person wrote on a page or a part of a document the connector stored only in part; fails_when=the next
  // revision, whole or cut, is written over it, or a page nobody edited, or a whole one, stays behind; seam=none
  it("keeps an edited page of a document stored in part when the document changes", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const EDIT = "What a person added.";
      const body = (word: string) => `${word} `.repeat(30).trim();
      const run = async (slug: string, version: string, text: string, cut: boolean, maxPartBytes = 4096) => {
        const adapter: SyncAdapter = {
          streams: () => [STREAM],
          page: async () => ({ ok: true, items: [{ externalId: slug, version, slug, type: "connector-file", title: "Doc", body: text, truth: { service: "drive", ...(cut ? { truncated: true } : {}) } }], checkpoint: `c${version}`, done: true }),
        };
        return (await runConnectorSync(db.storage, account(), { ...harness([]).deps, maxPartBytes, adapter })).counts;
      };
      const text = async (slug: string) => (await getPage(db.storage, slug))?.markdown_body;
      const error = async (id: string) => (await db.storage.engine().query<{ last_error: string }>(`SELECT last_error FROM connector_items WHERE external_id = $1`, [id])).rows[0]!.last_error;

      /** Words of a person in place of the document's. */
      const correct = async (slug: string, word: string) => {
        const page = (await getPage(db.storage, slug))!;
        await putPage(db.storage, { slug, type: page.type, allowAdHocType: true, title: page.title!, compiled_truth: page.compiled_truth, markdown_body: page.markdown_body.replace(word, EDIT), source_id: SOURCE, written_by: "owner" });
      };
      for (const next of [true, false]) {
        const slug = `test/acct/part-${next}`;
        await run(slug, "1", body("one"), true);
        // Memrain's own table is no edit, and stays.
        const take = await dispatchTool(db.storage, { name: "takes_add", arguments: { slug, expected_version: 1, claim: "An added note", kind: "take", holder: "world" } });
        expect(take.isError, take.content[0]!.text).toBeFalsy();
        expect(await run(slug, "2", body("second"), true)).toMatchObject({ items_failed: 0, pages_written: 1 });
        expect(await text(slug)).toContain("An added note");
        await correct(slug, "second");
        const edited = await text(slug);
        expect(await run(slug, "3", body("the third"), next)).toMatchObject({ items_failed: 1, items_held: 1, pages_written: 0 });
        expect(await text(slug)).toBe(edited!);
        expect(await error(slug)).toBe(EDITED_PAGE_REFUSAL);
        // The way out the message names.
        await deletePage(db.storage, slug, "owner", SOURCE);
        expect(await run(slug, "4", body("the fourth"), next)).toMatchObject({ items_failed: 0 });
        expect(await text(slug)).toStartWith(body("the fourth"));
      }

      const whole = "test/acct/whole";
      await run(whole, "1", body("one"), false);
      await correct(whole, "one");
      expect(await run(whole, "2", body("second"), false)).toMatchObject({ items_failed: 0 });
      // A whole document follows its source, and what the person wrote is carried along as a note.
      const { rest, notes } = splitOwnText((await text(whole))!);
      expect([rest.trim(), notes.startsWith(EDIT)]).toEqual([body("second"), true]);

      const long = "test/acct/long"; const part = `${long}/part-002`;
      await run(long, "1", body("one"), true, 64);
      expect(await run(long, "2", body("two"), true, 64)).toMatchObject({ items_failed: 0 });
      await correct(part, "two");
      const contents = await text(long);
      expect(await run(long, "3", body("the third"), false, 64)).toMatchObject({ items_failed: 1, items_held: 1, pages_written: 0 });
      expect(await error(long)).toBe(`${EDITED_PAGE_REFUSAL} The page is “${part}”.`);
      expect([await text(long), (await text(part))?.includes(EDIT)]).toEqual([contents!, true]);
      await deletePage(db.storage, part, "owner", SOURCE);
      expect(await run(long, "4", body("the fourth"), false, 64)).toMatchObject({ items_failed: 0 });
      expect(await text(part)).toContain("fourth");
    } finally { await db.close(); }
  });

  // Value: protects=a page saved at a part's address while the document is being written; fails_when=the address is looked at only
  // before the writes; why_new=the check before the write is not enough on its own.
  it("sees a page saved at a part's address while the document is being written", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const slug = "test/acct/late";
      const taken = `${slug}/part-002`;
      const h = harness([]);
      const first = await runConnectorSync(db.storage, account(), {
        ...h.deps, maxPartBytes: 64,
        // The first part is being made searchable: the second is not written yet.
        embedFn: async (t: string) => {
          if (await getPage(db.storage, taken) === null) await putPage(db.storage, { slug: taken, markdown_body: "saved meanwhile", source_id: SOURCE, written_by: "operator" });
          return deterministicEmbed(t);
        },
        adapter: { streams: () => [STREAM], page: async () => ({ ok: true, items: [{ externalId: "late", version: "1", slug, type: "note", title: "Doc", body: "some words ".repeat(20) }], checkpoint: "c1", done: true }) },
      });
      expect(first.counts).toMatchObject({ items_failed: 1, items_held: 1 });
      expect((await getPage(db.storage, taken))?.markdown_body).toBe("saved meanwhile");
    } finally { await db.close(); }
  });

  // Value: protects=one person's pages in the way of several documents; fails_when=their refusals read as the source being down,
  // so the listing never gets past them; why_new=only read failures were counted as an outage.
  it("holds several documents whose addresses are taken and still moves on", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const items = Array.from({ length: 6 }, (_, i) => ({ externalId: `x${i}`, version: "1", slug: `test/acct/x${i}`, type: "note", title: "Doc", body: "some words ".repeat(20) }));
      for (const i of items) await putPage(db.storage, { slug: `${i.slug}/part-001`, markdown_body: "a person's page", source_id: SOURCE, written_by: "operator" });
      const r = await runConnectorSync(db.storage, account(), { ...harness([]).deps, maxPartBytes: 64, adapter: { streams: () => [STREAM], page: async () => ({ ok: true, items, checkpoint: "past", done: true }) } });
      expect(r.counts).toMatchObject({ items_failed: 6, items_held: 6 });
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, STREAM)).toBe("past");
    } finally { await db.close(); }
  });

  it("stops writing mid-page once another run has taken its lock", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const stolen: SyncAdapter = {
        streams: () => [STREAM],
        page: async () => {
          // Another worker takes the lock over while this run is between heartbeats.
          await db.storage.engine().query(`UPDATE worker_lock SET holder = 'thief' WHERE id = $1`, [`connector-sync:${ACCOUNT_ID}`]);
          return { ok: true, items: [{ externalId: "s", version: "1", slug: "test/acct/s", type: "note", title: "S", body: "Never written." }], checkpoint: "c1", done: true };
        },
      };
      const r = await runConnectorSync(db.storage, account(), { ...harness([]).deps, adapter: stolen });
      expect(r.stop_reason).toBe("lock_lost");
      expect(await getPage(db.storage, "test/acct/s")).toBeNull();
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, STREAM)).toBeNull();
    } finally { await db.close(); }
  });

  // Value: protects=a pause or disconnect that commits while a run is going stops it before its next write, and
  // the run applies no deletions; fails_when=a running sync keeps writing pages for a paused account.
  it("stops writing mid-page once the account is paused", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      // An item an earlier run stored, which the paused run's page names as deleted upstream.
      await runConnectorSync(db.storage, account(), harness([wirePage([{ id: "x" }], "c0")]).deps);
      expect((await itemRow(db.storage, "x"))?.deleted_upstream_at).toBeNull();
      const pausing: SyncAdapter = {
        streams: () => [STREAM],
        page: async () => {
          // The member is disabled, so its account is paused while this run fetches.
          await db.storage.engine().query(`UPDATE connector_accounts SET status = 'paused' WHERE id = $1`, [ACCOUNT_ID]);
          return { ok: true, items: [{ externalId: "p", version: "1", slug: "test/acct/p", type: "note", title: "P", body: "Never written." }], deletions: ["x"], checkpoint: "c1", done: true };
        },
      };
      const h = harness([]);
      const r = await runConnectorSync(db.storage, account(), { ...h.deps, adapter: pausing });
      expect(r.stop_reason).toBe("account_inactive");
      expect(await getPage(db.storage, "test/acct/p")).toBeNull();
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, STREAM)).toBe("c0");
      expect((await itemRow(db.storage, "x"))?.deleted_upstream_at).toBeNull();
      expect(r.counts.deletions_seen).toBe(0);
      expect(h.deleted).toEqual([]);
    } finally { await db.close(); }
  });

  it("lets the owner retry held items before their back-off ends, and keeps the notice until one is read", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const bad = () => wirePage([{ id: "bad", broken: "parse_error" }], "c1");
      for (let i = 0; i < 3; i++) await runConnectorSync(db.storage, account(), harness([bad()]).deps);
      expect((await itemRow(db.storage, "bad"))?.held_reason).toBe("parse_error");
      expect(await retryHeldItems(db.storage.engine(), ACCOUNT_ID)).toBe(1);
      // A click fixes nothing by itself: the item stays held, and a second click changes nothing.
      expect(await retryHeldItems(db.storage.engine(), ACCOUNT_ID)).toBe(1);
      expect(await openNotices(db.storage)).toEqual(["items_held"]);
      const fixed = await runConnectorSync(db.storage, account(), harness([wirePage([{ id: "bad" }], "c2")]).deps);
      expect(fixed.counts.pages_written).toBe(1);
      expect(await itemRow(db.storage, "bad")).toMatchObject({ held_reason: null, page_slug: "test/acct/bad" });
      expect(await openNotices(db.storage)).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=a run suspended after its last check writes no deletion, no cursor and no last run over those of the
  // run that took its lock, or over a settings save; fails_when=the write itself does not ask who holds the account;
  // why_new=the test above loses the lock before that check. no_claim=PGLite has one connection, so the row locks
  // against a takeover in the middle of the write are not exercised.
  it.each(["deletion", "refetched deletion", "cursor"] as const)("writes no %s once another run or a settings save came in between", async (what) => {
    for (const by of ["takeover", "save"] as const) {
      const db = await open();
      try {
        await setup(db.storage);
        const e = db.storage.engine();
        await e.query(`UPDATE connector_accounts SET enabled = TRUE WHERE id = $1`, [ACCOUNT_ID]);
        await holdTwo(db.storage);
        await runConnectorSync(db.storage, account(), harness([wirePage([{ id: "live" }], "c2")]).deps);
        if (what === "refetched deletion") await retryHeldItems(e, ACCOUNT_ID);
        const recorded: string[] = [];
        const h = harness([]);
        const deps: SyncDeps = {
          ...h.deps,
          accounts: { ...h.deps.accounts, recordRun: async (_id, r) => void recorded.push(String(r.stop_reason)) },
          adapter: {
            streams: () => [STREAM],
            page: async () => ({ ok: true, items: [], deletions: what === "deletion" ? ["live"] : [], checkpoint: "c3", done: true }),
            ...(what === "refetched deletion" ? { refetch: async () => ({ kind: "deleted" as const }) } : {}),
          },
        };
        const storage = changedBeforeWrite(db.storage, () => by === "takeover"
          ? e.query(`UPDATE worker_lock SET holder = 'successor' WHERE id = $1`, [`connector-sync:${ACCOUNT_ID}`])
          : e.query(`UPDATE connector_accounts SET config = config || '{"drive_scope_revision": 2}'::jsonb WHERE id = $1`, [ACCOUNT_ID]));
        expect((await runConnectorSync(storage, account(), deps)).stop_reason).toBe(by === "takeover" ? "lock_lost" : "settings_changed");
        expect(await readCursor(e, ACCOUNT_ID, STREAM)).toBe("c2");
        for (const id of ["live", "missing", "stale"]) expect((await itemRow(db.storage, id))?.deleted_upstream_at).toBeNull();
        expect(recorded).toEqual([]);
      } finally { await db.close(); }
    }
  });

  // Value: protects=a run that lost the account after its check for the item changes nothing of what the run after it
  // stored: no page, part or item row; fails_when=one of these is written without asking, in its own
  // transaction, who holds the account; why_new=the test above covers the cursor and the deletion marks only.
  // no_claim=PGLite has one connection; connector_fence_race_pg.test.ts covers a change in the middle of a write.
  it.each(["page", "parts", "settlement", "skip", "failure", "release", "refusal"] as const)("leaves the next run's %s alone once it lost the account", async (what) => {
    for (const by of ["takeover", "save"] as const) {
      const db = await open();
      try {
        const e = db.storage.engine();
        const label = "owner@example.test";
        await registerSource(e, { id: SOURCE, kind: "meeting", pathPrefix: "test/acct/" });
        await e.query(
          `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label, enabled) VALUES ($1, $2, 'test', 'admin:operator', $3, TRUE)`,
          [ACCOUNT_ID, SOURCE, label]);
        const slug = "test/acct/m";
        const truth = { origin: "connector", trust: "untrusted", account: accountRef(label, "test") };
        const text = (word: string, lines: number) => Array.from({ length: lines }, (_, i) => `${word} ${i} of a meeting that goes on for quite a while.\n\n`).join("");
        const rendered = (version: string, body: string): SyncItem =>
          ({ externalId: "m", version, slug, type: "note", title: "M", body, truth });
        const base = { ...harness([]).deps, maxPartBytes: 200 };
        const acct = account({ accountLabel: label });
        const listing = (item: SyncItem): SyncAdapter => ({ streams: () => [STREAM], page: async () => ({ ok: true, items: [item], checkpoint: "c9", done: true }) });
        await runConnectorSync(db.storage, acct, { ...base, adapter: listing(rendered("1", text("Old", 8))) });
        const byId = what === "release" || what === "refusal";
        if (byId) await e.query(`UPDATE connector_items SET held_reason = 'parse_error', held_until = NOW() - INTERVAL '1 day', fail_count = 3 WHERE external_id = 'm'`);
        if (what === "skip" || what === "failure") await e.query(`UPDATE connector_items SET page_slug = NULL`);

        const state = async () => JSON.stringify([
          (await e.query(`SELECT slug, content_hash, deleted_at::text AS gone FROM pages ORDER BY slug`)).rows,
          (await e.query(`SELECT external_id, external_version, page_slug, content_hash, held_reason, held_until::text AS until, fail_count, last_error FROM connector_items ORDER BY external_id`)).rows,
        ]);
        let stored = "";
        const lose = async () => {
          if (stored !== "") return;
          await e.query(by === "takeover"
            ? `UPDATE worker_lock SET holder = 'successor' WHERE id = $1`
            : `UPDATE connector_accounts SET config = config || '{"channels": ["other"]}'::jsonb WHERE id::text = replace($1, 'connector-sync:', '')`, [`connector-sync:${ACCOUNT_ID}`]);
          // What the run after it stored: its own page and item row.
          if (what === "page") await putPage(db.storage, { slug, title: "M", markdown_body: "The newer text.", source_id: SOURCE, compiled_truth: truth });
          await e.query(`UPDATE connector_items SET external_version = '9', content_hash = 'newer', last_error = 'newer' WHERE external_id = 'm'`);
          stored = await state();
        };
        const item: SyncItem = what === "skip" ? { externalId: "m", version: "2", skipped: { code: "unsupported_type", message: "not read" } }
          : what === "failure" ? { externalId: "m", version: "2", failure: { code: "parse_error", message: "cannot read m" } }
          : rendered("2", text("Stale", what === "parts" ? 4 : 1));
        const adapter: SyncAdapter = byId
          ? { streams: () => [], page: async () => { throw new Error("not listed"); }, refetch: async () => what === "release" ? { kind: "released" }
            : { kind: "failed", response: { class: "forbidden", status: 403, body: null, next: null, error: "HTTP 403" } } }
          : listing(item);
        // The page is stored by then; the embedding is what takes time.
        const embedding = what === "parts" || what === "settlement";
        let embeds = 0;
        const embedFn = async (t: string) => {
          if (embedding && (what === "settlement" || t.includes("part-001"))) { embeds++; await lose(); }
          return deterministicEmbed(t);
        };
        const storage = embedding ? db.storage : changedBeforeWrite(db.storage, lose, /INTO connector_items|UPDATE connector_items/);
        const recorded: string[] = [];
        const r = await runConnectorSync(storage, acct, { ...base, adapter, embedFn, accounts: { ...base.accounts, recordRun: async (_id, x) => void recorded.push(String(x.stop_reason)) } });
        expect(stored).not.toBe("");
        expect(embeds > 0).toBe(embedding);
        expect(await state()).toBe(stored);
        expect(r.stop_reason).toBe(by === "takeover" ? "lock_lost" : "settings_changed");
        expect(recorded).toEqual([]);
      } finally { await db.close(); }
    }
  });

  // Value: protects=a held item the change feed never lists again is really fetched by its id once due, wherever the
  // cursor stands, for a page that was never written and for one left at an older text; fails_when=a retry only clears
  // the hold and waits for the provider to list the item again; why_new=the test above lists it again.
  it("fetches held items again by their id when the stream lists nothing", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      await holdTwo(db.storage);
      const asked: string[] = [];
      const deps = () => refetching(harness([wirePage([], "c2")]), asked, async ({ externalId, version }) =>
        ({ kind: "item", item: { externalId, version: version!, slug: `test/acct/${externalId}`, type: "note", title: "T", body: "New text." } }));
      // Neither due nor clicked: nothing is asked for.
      await runConnectorSync(db.storage, account(), deps());
      expect(asked).toEqual([]);

      await retryHeldItems(db.storage.engine(), ACCOUNT_ID);
      const r = await runConnectorSync(db.storage, account(), deps());
      expect(asked).toEqual(["missing", "stale"]);
      expect(r.counts.pages_written).toBe(2);
      for (const id of asked) {
        expect((await getPage(db.storage, `test/acct/${id}`))?.markdown_body).toContain("New text.");
        expect(await itemRow(db.storage, id)).toMatchObject({ fail_count: 0, held_reason: null });
      }
      expect(await openNotices(db.storage)).toEqual([]);

      // Nothing is held any more, so nothing is asked for again.
      await runConnectorSync(db.storage, account(), deps());
      expect(asked).toHaveLength(2);
    } finally { await db.close(); }
  });

  // Value: protects=a refetched item stays held and due, with its notice, until its links and enrichment are done, so a
  // process that dies in between, or a link query that fails, is made up for by the next run although no stream lists it;
  // fails_when=storing the page ends the hold; why_new=the enrichment test above fails only the hook, after the links.
  it("keeps a refetched item held until its page is linked and enriched", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      await holdTwo(db.storage);
      const e = db.storage.engine();
      const enrich = { kind: "mail" as const, occurredAt: null, participants: [], bulk: false } as unknown as NonNullable<Extract<SyncItem, { body: string }>["enrich"]>;
      const enriched: string[] = [];
      const deps = (): SyncDeps => ({
        ...refetching(harness([wirePage([], "c2")]), [], async ({ externalId, version }) => ({ kind: "item", item: {
          externalId, version: version!, slug: `test/acct/${externalId}`, type: "note", title: "T", body: "New text.", ...(externalId === "stale" ? { enrich } : {}),
        } })),
        onItemWritten: async (_s, it) => void enriched.push(it.externalId),
      });
      // What a process started now would find, at the moment the page is stored and its links are not.
      const atLinking: unknown[] = [];
      const real = links.syncWikilinksForPage;
      const linked = spyOn(links, "syncWikilinksForPage").mockImplementation(async (...args) => {
        atLinking.push([args[1], (await dueHeldItems(e, ACCOUNT_ID, new Date())).map((i) => i.externalId), await openNotices(db.storage)]);
        if (atLinking.length <= 2) throw new TypeError("connection lost");
        return real(...args);
      });
      try {
        await retryHeldItems(e, ACCOUNT_ID);
        const cut = await runConnectorSync(db.storage, account(), deps());
        expect(cut.counts.pages_written).toBe(2);
        expect(atLinking).toEqual([
          ["test/acct/missing", ["missing", "stale"], ["items_held"]],
          ["test/acct/stale", ["stale"], ["items_held"]],
        ]);
        expect(enriched).toEqual([]);
        for (const id of ["missing", "stale"]) expect((await itemRow(db.storage, id))?.held_reason).toBe("enrich_failed");
        expect(await openNotices(db.storage)).toEqual(["items_held"]);

        // The page is unchanged now; its links and enrichment still run.
        await retryHeldItems(e, ACCOUNT_ID);
        const done = await runConnectorSync(db.storage, account(), deps());
        expect(done.counts.pages_written).toBe(0);
        expect(atLinking).toHaveLength(4);
        expect(enriched).toEqual(["stale"]);
        for (const id of ["missing", "stale"]) expect(await itemRow(db.storage, id)).toMatchObject({ fail_count: 0, held_reason: null });
        expect(await openNotices(db.storage)).toEqual([]);
      } finally { linked.mockRestore(); }
    } finally { await db.close(); }
  });

  // Value: protects=a refetch that fails keeps the item held with its reason and a longer wait, on its own schedule a
  // bounded number of times, a refusal (403, 404) only on the owner's click, while a provider outage uses up no try;
  // fails_when=a failed refetch drops the hold, loops every run, or an outage blames or parks a held item.
  it("keeps an item held when its refetch fails, tries again later a bounded number of times, and a refusal only on a click", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      await holdTwo(db.storage);
      const e = db.storage.engine();
      const asked: string[] = [];
      const answer: Record<string, RefetchResult> = {
        missing: { kind: "failed", response: { class: "forbidden", status: 404, body: null, next: null, error: "HTTP 404" } },
        stale: { kind: "failed", response: { class: "server_error", status: 503, body: null, next: null, error: "HTTP 503" } },
      };
      const run = () => runConnectorSync(db.storage, account(), refetching(harness([wirePage([], "c2")]), asked, async ({ externalId }) => answer[externalId]!));
      const makeDue = () => e.query(`UPDATE connector_items SET held_until = NOW() - interval '1 minute' WHERE account_id = $1 AND held_reason IS NOT NULL`, [ACCOUNT_ID]);

      await retryHeldItems(e, ACCOUNT_ID);
      const r = await run();
      expect(r.status).toBe("nothing_new");
      expect(asked).toEqual(["missing", "stale"]);
      expect((await itemRow(db.storage, "missing"))?.held_reason).toBe("http_404");
      expect((await itemRow(db.storage, "stale"))?.held_reason).toBe("parse_error");
      expect(await openNotices(db.storage)).toEqual(["items_held"]);
      await run();
      expect(asked).toHaveLength(2);

      // Its waits passing, the refusal is not asked for again, and the outage costs the item none of its tries.
      const waits = async () => { for (let i = 0; i < 12; i++) { await makeDue(); await run(); } };
      await waits();
      expect(asked.filter((id) => id === "missing")).toHaveLength(1);
      expect(asked.filter((id) => id === "stale")).toHaveLength(13);
      expect(Number((await itemRow(db.storage, "stale"))?.fail_count)).toBe(3);
      // The item's own failure is tried until the limit.
      asked.length = 0;
      answer.stale = { kind: "item", item: { externalId: "stale", version: "2", failure: { code: "parse_error", message: "cannot read stale" } } };
      await waits();
      expect(asked).toEqual(Array(HOLD_RETRY_MAX - 3).fill("stale"));
      expect((await getPage(db.storage, "test/acct/stale"))?.markdown_body).toContain("Old text.");

      asked.length = 0;
      await retryHeldItems(e, ACCOUNT_ID);
      answer.missing = { kind: "deleted" };
      answer.stale = { kind: "released" };
      await run();
      expect(asked).toEqual(["missing", "stale"]);
      // Gone upstream, and no longer read by the account: neither is held; the page of the second one stays.
      expect((await itemRow(db.storage, "missing"))).toMatchObject({ held_reason: null });
      expect((await itemRow(db.storage, "stale"))).toMatchObject({ held_reason: null, page_slug: "test/acct/stale" });
      expect(await openNotices(db.storage)).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=a file below a folder that could not be read is read again by itself whenever the folder answers;
  // fails_when=the folder's silence uses up the file's tries, and it waits for the owner's click for good.
  it("goes on asking for an item whose folder could not be read, after the other held ones", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      await holdTwo(db.storage);
      const e = db.storage.engine();
      const asked: string[] = [];
      const unread = (id: string): RefetchResult => ({ kind: "item", item: { externalId: id, version: "2", failure: { code: "folder_unread", message: "folder", holdNow: true } } });
      let answer = (id: string): RefetchResult => (id === "stale" ? unread(id) : { kind: "item", item: { externalId: id, version: "2", failure: { code: "parse_error", message: "cannot read" } } });
      const run = async () => {
        await e.query(`UPDATE connector_items SET held_until = NOW() - interval '1 minute' WHERE account_id = $1 AND held_reason IS NOT NULL`, [ACCOUNT_ID]);
        asked.length = 0;
        await runConnectorSync(db.storage, account(), refetching(harness([wirePage([], "c2")]), asked, async ({ externalId }) => answer(externalId)));
      };
      await run();
      await e.query(`UPDATE connector_items SET held_until = NOW() - interval '2 hours' WHERE external_id = 'stale'`);
      for (let i = 0; i < 4; i++) await run();
      expect(asked).toEqual(["missing", "stale"]);
      for (let i = 0; i < 10; i++) await run();
      expect(asked).toEqual(["stale"]);
      answer = (id) => ({ kind: "item", item: { externalId: id, version: "2", failure: { code: "parse_error", message: "cannot read" } } });
      // The folder answers: the file has tries of its own left.
      await run();
      await run();
      expect(asked).toEqual(["stale"]);
    } finally { await db.close(); }
  });

  // Value: protects=the same revision is not tried again through the listing either once its tries are spent, and a new
  // revision or the owner's click opens it; fails_when=a listing after the back-off reads it and counts on;
  // why_new=the test above reaches the limit through the refetch alone.
  it("stops trying a listed item once its tries are spent, until it changes or the owner retries", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      await holdTwo(db.storage);
      const e = db.storage.engine();
      const list = (v: string, broken?: string) => runConnectorSync(db.storage, account(),
        harness([wirePage([{ id: "missing", v, broken, body: "Readable." }, { id: "stale", v, broken, body: "Readable." }], "c1")]).deps);
      for (let i = 0; i < 12; i++) {
        await e.query(`UPDATE connector_items SET held_until = NOW() - interval '1 minute' WHERE account_id = $1`, [ACCOUNT_ID]);
        await list("2", "parse_error");
      }
      for (const id of ["missing", "stale"]) expect(Number((await itemRow(db.storage, id))?.fail_count)).toBe(HOLD_RETRY_MAX);
      const parked = await list("2");
      expect(parked.counts).toMatchObject({ items_skipped_held: 2, pages_written: 0 });
      expect(await openNotices(db.storage)).toEqual(["items_held"]);

      await e.query(`UPDATE connector_items SET external_version = '1' WHERE account_id = $1 AND external_id = 'missing'`, [ACCOUNT_ID]);
      expect((await list("2")).counts).toMatchObject({ items_skipped_held: 1, pages_written: 1 });
      await retryHeldItems(e, ACCOUNT_ID);
      expect((await list("2")).counts.pages_written).toBe(1);
      expect((await getPage(db.storage, "test/acct/stale"))?.markdown_body).toContain("Readable.");
      expect(await openNotices(db.storage)).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=a database or network failure while the stored page is linked and enriched costs the item none of its
  // tries: a refetched one stays held and is tried again, a listed one keeps the cursor before it; fails_when=such an
  // error counts like one the item caused, so ten of them park a healthy item; why_new=the enrichment tests above
  // throw errors of the item's own.
  it("spends no try of an item when linking its page fails for want of the database", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      await holdTwo(db.storage);
      const e = db.storage.engine();
      const errors = [
        Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" }),
        Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
        new DOMException("The operation timed out.", "TimeoutError"),
        Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }),
      ];
      let n = 0;
      const deps = () => refetching(harness([wirePage([], "c2")]), [], async ({ externalId, version }) =>
        ({ kind: "item", item: { externalId, version: version!, slug: `test/acct/${externalId}`, type: "note", title: "T", body: "New text." } }));
      const linked = spyOn(links, "syncWikilinksForPage").mockImplementation(async () => { throw errors[n++ % errors.length]; });
      try {
        for (let i = 0; i < 12; i++) {
          await e.query(`UPDATE connector_items SET held_until = NOW() - interval '1 minute' WHERE account_id = $1 AND held_reason IS NOT NULL`, [ACCOUNT_ID]);
          await runConnectorSync(db.storage, account(), deps());
        }
        for (const id of ["missing", "stale"]) {
          expect(await itemRow(db.storage, id)).toMatchObject({ held_reason: "parse_error", fail_count: 3 });
        }
        expect(n).toBe(24);
        const listed = await runConnectorSync(db.storage, account(), harness([wirePage([{ id: "fresh" }], "c3")]).deps);
        expect(listed).toMatchObject({ status: "partial", counts: { items_held: 0 } });
        expect(await itemRow(db.storage, "fresh")).toMatchObject({ held_reason: null, fail_count: 0 });
        expect(await readCursor(e, ACCOUNT_ID, STREAM)).toBe("c2");
      } finally { linked.mockRestore(); }
      await retryHeldItems(e, ACCOUNT_ID);
      await runConnectorSync(db.storage, account(), deps());
      for (const id of ["missing", "stale"]) expect(await itemRow(db.storage, id)).toMatchObject({ held_reason: null, fail_count: 0 });
      await runConnectorSync(db.storage, account(), harness([wirePage([{ id: "fresh" }], "c3")]).deps);
      expect(await readCursor(e, ACCOUNT_ID, STREAM)).toBe("c3");
    } finally { await db.close(); }
  });

  // Value: protects=a page handed over to its other copy, which was not held, still gets its links when the database
  // fails right then; fails_when=only an item already held is remembered for a later try, since no stream lists this
  // one; why_new=the test above refetches held items.
  it("tries the links of a page handed over to another copy again", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const copies = (gone: boolean): SyncAdapter => ({
        ...adapter,
        copyOrder: (id) => (id === "a" ? (gone ? null : 0) : 1),
        refetch: async ({ externalId, version }) => ({ kind: "item", item: { externalId, version: version!, slug: "test/acct/a", type: "note", title: "T", body: "From b.", dedupeKey: "k" } }),
      });
      const run = (gone: boolean, page: Recorded) => { const h = harness([page]); return runConnectorSync(db.storage, account(), { ...h.deps, adapter: copies(gone) }); };
      await run(false, wirePage([{ id: "a", dk: "k" }, { id: "b", dk: "k" }], "c1"));
      const linked = spyOn(links, "syncWikilinksForPage").mockImplementation(async () => { throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }); });
      try {
        await run(true, wirePage([], "c2"));
        expect((await getPage(db.storage, "test/acct/a"))?.markdown_body).toContain("From b.");
        expect((await itemRow(db.storage, "b"))?.held_reason).toBe("enrich_failed");
      } finally { linked.mockRestore(); }
      await retryHeldItems(db.storage.engine(), ACCOUNT_ID);
      await run(true, wirePage([], "c2"));
      expect(await itemRow(db.storage, "b")).toMatchObject({ held_reason: null, fail_count: 0 });
    } finally { await db.close(); }
  });

  it("pauses the account for a reconnect on a refused refresh, keeps the cursor and tells the owner", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      await writeCursor(db.storage.engine(), ACCOUNT_ID, STREAM, "c9");
      const dead: TokenSource = { token: async () => TOKEN, refresh: async () => { throw new ReauthRequiredError("invalid_grant"); } };
      const h = harness([{ status: 401, headers: {}, body: { error: "invalid_token" } }], { tokenSource: dead });
      const r = await runConnectorSync(db.storage, account(), h.deps);
      expect(r.status).toBe("auth_required");
      expect(r.stop_reason).toBe("needs_reconnect");
      expect(h.reconnects).toEqual([ACCOUNT_ID]);
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, STREAM)).toBe("c9");
      expect(await openNotices(db.storage)).toEqual(["needs_reconnect"]);
      expect((await checkConnectorHealth(db.storage.engine())).detail).toContain("reconnect");

      // The paused account does not run, and its token is not touched.
      const paused = harness([]);
      const skipped = await runConnectorSync(db.storage, account({ status: "needs_reconnect" }), paused.deps);
      expect(skipped.status).toBe("skipped");
      expect(paused.tokenCalls).toBe(0);
    } finally { await db.close(); }
  });

  // Value: protects=a refusal of the credential a run started with parks nothing once the owner reconnected, saved other
  // settings or another run took the account; fails_when=the park or its notice asks only whether the account is active;
  // why_new=the test above changes nothing while the provider answers.
  it.each([
    ["reconnect", "settings_changed"], ["save", "settings_changed"], ["takeover", "lock_lost"], ["renewal", "needs_reconnect"],
  ] as const)("ends a run whose credential was refused after a %s meanwhile with %s", async (by, reason) => {
    const kek = kekFromBytes(Buffer.alloc(32, 7));
    for (const opening of [true, false]) {
      const db = await open();
      try {
        await setup(db.storage);
        const e = db.storage.engine();
        await e.query(`UPDATE connector_accounts SET enabled = TRUE WHERE id = $1`, [ACCOUNT_ID]);
        const store = () => storeCredential(e, kek, { id: ACCOUNT_ID, provider: "test" }, { access_token: TOKEN }, { scopes: [], expiresAt: null });
        await store();
        await e.query(`UPDATE connector_credentials SET created_at = NOW() - INTERVAL '1 day'`);
        const refused = async (): Promise<never> => {
          if (by === "reconnect") await store();
          else if (by === "renewal") await e.query(`UPDATE connector_credentials SET updated_at = NOW()`);
          else if (by === "save") await setAccountConfig(e, ACCOUNT_ID, { channels: ["other"] });
          else await e.query(`UPDATE worker_lock SET holder = 'successor' WHERE id = $1`, [`connector-sync:${ACCOUNT_ID}`]);
          throw new ReauthRequiredError("invalid_grant");
        };
        const h = harness([{ status: 401, headers: {}, body: { error: "invalid_token" } }], { tokenSource: { token: async () => TOKEN, refresh: refused } });
        const recorded: string[] = [];
        // With the settings the run starts with, as the runtime hands them over.
        const r = await runConnectorSync(db.storage, toSyncAccount((await getAccount(e, ACCOUNT_ID))!), {
          ...h.deps, ...(opening ? { tokenSource: refused } : {}),
          accounts: { ...h.deps.accounts, recordRun: async (_id, x) => void recorded.push(String(x.stop_reason)) },
        });
        const parks = by === "renewal";
        expect(r.stop_reason).toBe(reason);
        expect(h.reconnects).toEqual(parks ? [ACCOUNT_ID] : []);
        expect(await openNotices(db.storage)).toEqual(parks ? ["needs_reconnect"] : []);
        expect(recorded).toEqual(parks ? ["needs_reconnect"] : []);
      } finally { await db.close(); }
    }
  });

  it("sweeps the account's pages past their retention window after a run, and not after one that needs a reconnect", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const swept: number[] = [];
      const h = harness([wirePage([{ id: "a" }], "c1")]);
      const r = await runConnectorSync(db.storage, account(), { ...h.deps, sweepRetention: async () => { swept.push(1); return 2; } });
      expect(r.status).toBe("success");
      expect(swept).toEqual([1]);
      expect(r.counts.retention_deleted).toBe(2);

      const dead: TokenSource = { token: async () => TOKEN, refresh: async () => { throw new ReauthRequiredError("invalid_grant"); } };
      const stopped = harness([{ status: 401, headers: {}, body: { error: "invalid_token" } }], { tokenSource: dead });
      const r2 = await runConnectorSync(db.storage, account(), { ...stopped.deps, sweepRetention: async () => { swept.push(2); return 0; } });
      expect(r2.stop_reason).toBe("needs_reconnect");
      expect(swept).toEqual([1]);
    } finally { await db.close(); }
  });

  it("settles a fetched page whole past the per-run item cap, then asks for no further page", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const h = harness([wirePage([{ id: "a" }, { id: "b" }, { id: "c" }], "c1", true), wirePage([{ id: "d" }], "c2")],
        { env: { MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "2" } });
      const r = await runConnectorSync(db.storage, account(), h.deps);
      expect(r.status).toBe("partial");
      expect(r.stop_reason).toBe("item_cap_reached");
      expect(r.counts.pages_written).toBe(3);
      expect(h.urls).toHaveLength(1);
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, STREAM)).toBe("c1");
    } finally { await db.close(); }
  });

  it("tells the adapter how many items the run may still store, and fetches no page once none are left", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      // 1 item already seen today: the daily cap leaves 4, the run cap 3.
      await runConnectorSync(db.storage, account(), harness([wirePage([{ id: "z" }], "c0")]).deps);
      const h = harness([wirePage([{ id: "a" }, { id: "b" }], "c1", true), wirePage([{ id: "c" }], "c2", true), wirePage([{ id: "d" }], "c3")],
        { env: { MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "3" } });
      const budgets: unknown[] = [];
      const inner = h.deps.adapter;
      h.deps.adapter = { streams: inner.streams, page: async (ctx) => { budgets.push(ctx.budget); return inner.page(ctx); } };
      const r = await runConnectorSync(db.storage, account({ itemCapDaily: 5 }), h.deps);
      expect(budgets).toEqual([{ remaining: 3, perRun: 3 }, { remaining: 1, perRun: 3 }]);
      expect(r).toMatchObject({ status: "partial", stop_reason: "item_cap_reached" });
      // Both pages settled, so the cursor sits past them; the third page was never asked for.
      expect(h.urls).toHaveLength(2);
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, STREAM)).toBe("c2");
    } finally { await db.close(); }
  });

  // Value: protects=an adapter that spent its own per-run allowance ends the stream for this run without finishing it:
  // no further page, the cursor where it settled, and a run that is not a failure; fails_when=the engine keeps asking
  // for pages (up to its page limit) or records the stream as done.
  it("stops asking for pages once the adapter says it spent its own allowance", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const h = harness([wirePage([{ id: "a" }], "c1", true), wirePage([{ id: "b" }], "c2")]);
      const inner = h.deps.adapter;
      h.deps.adapter = { streams: inner.streams, page: async (ctx) => {
        const res = await inner.page(ctx);
        return res.ok ? { ...res, spent: true } : res;
      } };
      const r = await runConnectorSync(db.storage, account(), h.deps);
      expect(r.status).toBe("success");
      expect(r.streams[0]!.clean).toBe(false);
      expect(h.urls).toHaveLength(1);
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, STREAM)).toBe("c1");
    } finally { await db.close(); }
  });

  // Value: protects=an account whose client sent its run's request allowance (its share of an organization's budget)
  // stops for this run, every stream, without a failure, and resumes from its cursor next run; fails_when=the engine
  // keeps fetching pages past the allowance, or reports the run as failed or partial.
  it("ends the run once the client's request allowance is spent", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const h = harness([wirePage([{ id: "a" }], "c1", true), wirePage([{ id: "b" }], "c2")]);
      const make = h.deps.client;
      h.deps.client = (a, ts) => {
        const c = make(a, ts);
        let sent = 0;
        const get = c.get.bind(c);
        c.get = async (...args: Parameters<typeof c.get>) => {
          const res = await get(...args);
          sent++;
          return res;
        };
        c.allowanceSpent = () => sent >= 1;
        return c;
      };
      const r = await runConnectorSync(db.storage, account(), h.deps);
      expect(r.status).toBe("success");
      expect(h.urls).toHaveLength(1);
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, STREAM)).toBe("c1");
    } finally { await db.close(); }
  });

  // Value: protects=a page cut by the client's allowance (an adapter that could not save its place) ends the run
  // cleanly, the cursor where the last whole page left it; fails_when=it is reported as a failed fetch.
  it("ends the run cleanly when a page answers with the spent allowance", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const h = harness([wirePage([{ id: "a" }], "c1", true)]);
      const inner = h.deps.adapter;
      let pages = 0;
      h.deps.adapter = { streams: inner.streams, page: async (ctx) => (pages++ === 0 ? inner.page(ctx)
        : { ok: false, response: { class: "rate_limited", status: 0, body: null, next: null, error: "allowance", allowanceSpent: true } }) };
      const r = await runConnectorSync(db.storage, account(), h.deps);
      expect(r.status).toBe("success");
      expect(r.stop_reason).toBeNull();
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, STREAM)).toBe("c1");
    } finally { await db.close(); }
  });

  it("refuses to start once the daily item cap or dollar cap is spent, without touching the credential", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const zero = harness([]);
      const r = await runConnectorSync(db.storage, account({ spendCapUsdDaily: 0 }), zero.deps);
      expect(r).toMatchObject({ status: "partial", stop_reason: "cap_reached" });
      expect(zero.tokenCalls).toBe(0);

      await logSpend(db.storage.engine(), { clientId: `connector:${ACCOUNT_ID}`, operation: "embed", costUsd: 2 });
      const spent = harness([]);
      expect((await runConnectorSync(db.storage, account({ spendCapUsdDaily: 1 }), spent.deps)).stop_reason).toBe("cap_reached");

      // Past its first listing: the two items are new ones, which may take the whole cap.
      const synced = { [BACKFILL_DONE_KEY]: { [STREAM]: "2026-11-01T00:00:00.000Z" } };
      await runConnectorSync(db.storage, account({ spendCapUsdDaily: 100, config: synced }), harness([wirePage([{ id: "a" }, { id: "b" }], "c1")]).deps);
      const items = harness([]);
      const capped = await runConnectorSync(db.storage, account({ spendCapUsdDaily: 100, itemCapDaily: 2 }), items.deps);
      expect(capped.stop_reason).toBe("item_cap_reached");
      expect(items.tokenCalls).toBe(0);
    } finally { await db.close(); }
  });

  it("does nothing while the global switch is off, the account is disabled, or another run holds it", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const off = harness([], { env: { MEMRAIN_CONNECTORS_ENABLED: "0" } });
      expect((await runConnectorSync(db.storage, account(), off.deps)).stop_reason).toBe("connectors_disabled");
      const disabled = harness([]);
      expect((await runConnectorSync(db.storage, account({ enabled: false }), disabled.deps)).stop_reason).toBe("account_disabled");
      expect(await acquireWorkerLock(db.storage.engine(), `connector-sync:${ACCOUNT_ID}`, "someone-else", 600)).toBe(true);
      const locked = harness([]);
      expect((await runConnectorSync(db.storage, account(), locked.deps)).stop_reason).toBe("locked");
      expect(off.tokenCalls + disabled.tokenCalls + locked.tokenCalls).toBe(0);
    } finally { await db.close(); }
  });

  it("fails closed when the credential cannot be opened (no key), without pausing the account", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const h = harness([]);
      h.deps = { ...h.deps, tokenSource: async () => { throw new Error("MEMRAIN_CONNECTOR_KEK is not set"); } };
      const r = await runConnectorSync(db.storage, account(), h.deps);
      expect(r).toMatchObject({ status: "partial", stop_reason: "credentials_unavailable" });
      expect(h.reconnects).toEqual([]);
      expect(h.urls).toEqual([]);
    } finally { await db.close(); }
  });
});
