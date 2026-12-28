/**
 * Older items (core/connectors/older.ts) through the sync engine: a longer
 * history chosen after the first sync loads what lies before it, for any
 * adapter that says how, inside the backfill caps and without ever marking
 * anything as deleted.
 */
import { describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { getPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { ConnectorClient } from "../src/core/connectors/client.ts";
import { currentCursor, historyLow, nextRange, olderFirst, olderStream, parseOlderCursor, type OlderPageContext } from "../src/core/connectors/older.ts";
import { accountKeepDays } from "../src/core/connectors/retention.ts";
import { runConnectorSync, type SyncAccount, type SyncAdapter, type SyncDeps, type SyncItem } from "../src/core/connectors/sync-engine.ts";
import { readCursor } from "../src/core/connectors/sync-store.ts";
import type { Storage } from "../src/core/storage.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { fakeClock, replay } from "./github-recorded.ts";

const ORIGIN = ["https://api", "provider", "test"].join(".");
const ACCOUNT_ID = "6d2f0c1a-3b4e-4f5a-8b6c-7d8e9f0a1b2c";
const SOURCE = "conn-test";
const STREAM = "items";
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 27, 12);
const ago = (days: number): number => NOW - days * DAY;
const iso = (days: number): string => new Date(ago(days)).toISOString();

interface Mail { id: string; at: number }
const mail = (id: string, days: number): Mail => ({ id, at: ago(days) });
const itemOf = (m: Mail): SyncItem => ({ externalId: m.id, version: "1", slug: `test/acct/${m.id}`, type: "note", title: m.id, body: `Body of ${m.id}.` });

interface World {
  box: Mail[];
  /** Extra streams beside STREAM, and those whose older page answers with an error. */
  streams: string[];
  failing: Set<string>;
  /** Streams that cannot be read now. */
  closed: Set<string>;
  pageSize: number;
  calls: Array<Pick<OlderPageContext, "stream" | "from" | "to" | "pos">>;
  now: number;
}
const world = (box: Mail[], over: Partial<World> = {}): World => ({ box, streams: [STREAM], failing: new Set(), closed: new Set(), pageSize: 2, calls: [], now: NOW, ...over });

/** Live streams store what is newer than 14 days before NOW and keep that floor in the cursor; older pages go newest first. */
const adapterOf = (w: World): SyncAdapter => ({
  streams: () => w.streams,
  async page({ cursor }) {
    const items = cursor === null ? w.box.filter((m) => m.at >= ago(14)).map(itemOf) : [];
    return { ok: true, items, checkpoint: JSON.stringify({ floor: ago(14) }), done: true };
  },
  older: {
    kind: "chat",
    floor: (_s, cursor) => (JSON.parse(cursor) as { floor: number }).floor,
    async page({ client, stream, from, to, pos }) {
      w.calls.push({ stream, from, to, pos });
      if (w.failing.has(stream)) return { ok: false, response: await client.get("/v1/broken") };
      if (w.closed.has(stream)) return { ok: true, items: [], pos, skip: true };
      const all = w.box.filter((m) => m.at >= from && m.at < to).sort((a, b) => b.at - a.at);
      const start = pos === null ? 0 : Number(pos);
      const end = start + w.pageSize;
      return { ok: true, items: all.slice(start, end).map(itemOf), pos: end < all.length ? String(end) : null };
    },
  },
});

function deps(w: World, env: Record<string, string> = {}): SyncDeps {
  const clock = fakeClock();
  const token = { token: async () => "t", refresh: async () => "t" };
  const broken = replay(Array.from({ length: 5 }, () => ({ status: 500, headers: {}, body: {} })));
  return {
    adapter: adapterOf(w), tokenSource: async () => token,
    client: () => new ConnectorClient({ origin: ORIGIN, tokenSource: token, fetch: broken.fetch, now: clock.now, sleep: clock.sleep, maxRetries: 0, maxWaitMs: 1_000 }),
    accounts: { markNeedsReconnect: async () => {} },
    embedFn: async (t: string) => deterministicEmbed(t),
    env: { MEMRAIN_CONNECTORS_ENABLED: "1", ...env }, holder: "test-worker", now: () => w.now,
  };
}
const account = (config: Record<string, unknown> = {}): SyncAccount =>
  ({ id: ACCOUNT_ID, sourceId: SOURCE, provider: "test", enabled: true, status: "active", itemCapDaily: 5000, spendCapUsdDaily: 1, config: { retention_days: 0, ...config } });

async function setup(storage: Storage): Promise<void> {
  await registerSource(storage.engine(), { id: SOURCE, kind: "other", pathPrefix: "test/acct/" });
  await storage.engine().query(
    `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label) VALUES ($1, $2, 'test', 'admin:operator', 'owner@example.test')`,
    [ACCOUNT_ID, SOURCE]);
}
const older = async (s: Storage, stream = STREAM) => parseOlderCursor(await readCursor(s.engine(), ACCOUNT_ID, olderStream(stream)));
const stored = async (s: Storage) => (await s.engine().query<{ slug: string }>(
  `SELECT slug FROM pages WHERE slug LIKE 'test/acct/%' AND deleted_at IS NULL ORDER BY slug`)).rows.map((r) => r.slug.slice(10));

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`older items (${name})`, () => {
  it("loads nothing older until a longer history is chosen, then down to it, and never reads it twice", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const w = world([mail("new", 3), mail("m30", 30), mail("m60", 60), mail("m90", 90), mail("m400", 400)]);
      await runConnectorSync(db.storage, account(), deps(w));
      expect(await stored(db.storage)).toEqual(["new"]);
      expect(w.calls).toEqual([]);

      const year = account({ history_from: iso(365) });
      const r = await runConnectorSync(db.storage, year, deps(w));
      expect(r.status).toBe("success");
      expect(r.counts.deletions_seen).toBe(0);
      expect(await stored(db.storage)).toEqual(["m30", "m60", "m90", "new"]);
      expect(await older(db.storage)).toEqual({ v: 1, covered: ago(365), range: null, low: ago(365) });
      // The live cursor keeps its own floor.
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, STREAM)).toBe(JSON.stringify({ floor: ago(14) }));

      w.calls.length = 0;
      await runConnectorSync(db.storage, year, deps(w));
      expect(w.calls).toEqual([]);
      // Longer again: only what lies before the year already loaded.
      await runConnectorSync(db.storage, account({ history_from: iso(1000) }), deps(w));
      expect(w.calls).toEqual([{ stream: STREAM, from: ago(1000), to: ago(365), pos: null }]);
      expect(await stored(db.storage)).toContain("m400");
    } finally { await db.close(); }
  });

  it("stops at the backfill cap and goes on from the same place; a longer choice in between waits for the range", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const w = world([1, 2, 3, 4, 5].map((i) => mail(`m${i}`, 20 + i)).concat(mail("far", 300)));
      const env = { MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "2" };
      await runConnectorSync(db.storage, account(), deps(w, env));
      const first = await runConnectorSync(db.storage, account({ history_from: iso(100) }), deps(w, env));
      // The live stream is up to date: a good run, whose older items wait.
      expect(first).toMatchObject({ status: "success", stop_reason: "backfill_deferred" });
      expect(await stored(db.storage)).toEqual(["m1", "m2"]);
      expect(await older(db.storage)).toEqual({ v: 1, covered: ago(14), range: { from: ago(100), pos: "2" }, low: ago(100) });

      const longer = account({ history_from: iso(365) });
      await runConnectorSync(db.storage, longer, deps(w, env));
      expect(await stored(db.storage)).toEqual(["m1", "m2", "m3", "m4"]);
      for (let i = 0; i < 2; i++) await runConnectorSync(db.storage, longer, deps(w, env));
      expect(await stored(db.storage)).toEqual(["far", "m1", "m2", "m3", "m4", "m5"]);
      expect((await older(db.storage))!.covered).toBe(ago(365));
    } finally { await db.close(); }
  });

  it("a shorter history chosen in the middle drops what is left of the range and deletes nothing", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const w = world([mail("a", 20), mail("b", 21), mail("c", 200)]);
      const env = { MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "2" };
      await runConnectorSync(db.storage, account(), deps(w, env));
      await runConnectorSync(db.storage, account({ history_from: iso(365) }), deps(w, env));
      const r = await runConnectorSync(db.storage, account({ history_from: iso(10) }), deps(w, env));
      expect(r.counts.deletions_seen).toBe(0);
      expect(await stored(db.storage)).toEqual(["a", "b"]);
      expect(await older(db.storage)).toEqual({ v: 1, covered: ago(14), range: null, low: ago(365) });
    } finally { await db.close(); }
  });

  it("what age deleted is loaded again once it is kept longer", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const w = world([mail("new", 3), mail("m60", 60)]);
      const chosen = { history_from: iso(365) };
      await runConnectorSync(db.storage, account(), deps(w));
      await runConnectorSync(db.storage, account(chosen), deps(w));
      expect(await stored(db.storage)).toEqual(["m60", "new"]);
      // Age deletes the page and leaves the item's row.
      await db.storage.engine().query(`DELETE FROM pages WHERE slug = 'test/acct/m60'`);
      await runConnectorSync(db.storage, account({ ...chosen, retention_days: 30 }), deps(w));
      expect(await stored(db.storage)).toEqual(["new"]);
      expect((await older(db.storage))!.covered).toBeGreaterThanOrEqual(ago(30));

      await runConnectorSync(db.storage, account({ ...chosen, retention_days: 365 }), deps(w));
      expect(await stored(db.storage)).toEqual(["m60", "new"]);
      expect((await getPage(db.storage, "test/acct/m60"))?.markdown_body).toContain("Body of m60.");
    } finally { await db.close(); }
  });

  it("a history the keep time cuts short is through once: the same day reads nothing again", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const w = world([mail("new", 3), mail("m20", 20), mail("m60", 60)]);
      const cut = account({ history_from: iso(365), retention_days: 30 });
      await runConnectorSync(db.storage, account(), deps(w));
      await runConnectorSync(db.storage, cut, deps(w));
      expect(await stored(db.storage)).toEqual(["m20", "new"]);
      const calls = w.calls.length;
      w.now += 3_600_000;
      await runConnectorSync(db.storage, cut, deps(w));
      expect(w.calls.length).toBe(calls);
    } finally { await db.close(); }
  });

  it("a page someone deleted stays deleted", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const w = world([mail("m60", 60)]);
      await runConnectorSync(db.storage, account(), deps(w));
      await runConnectorSync(db.storage, account({ history_from: iso(100) }), deps(w));
      await db.storage.engine().query(`UPDATE pages SET deleted_at = now() WHERE slug = 'test/acct/m60'`);
      await db.storage.engine().query(`UPDATE connector_cursors SET cursor = $2 WHERE account_id = $1 AND stream LIKE 'older:%'`,
        [ACCOUNT_ID, JSON.stringify({ v: 1, covered: ago(14), range: null })]);
      await runConnectorSync(db.storage, account({ history_from: iso(100) }), deps(w));
      expect(w.calls).toHaveLength(2);
      expect(await stored(db.storage)).toEqual([]);
    } finally { await db.close(); }
  });

  it("one stream's failure keeps its place and does not hold up the others", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const w = world([mail("m60", 60)], { streams: ["bad", STREAM], failing: new Set(["bad"]) });
      await runConnectorSync(db.storage, account(), deps(w));
      const r = await runConnectorSync(db.storage, account({ history_from: iso(100) }), deps(w));
      expect(r.stop_reason).toBe("fetch_failed");
      expect(await stored(db.storage)).toEqual(["m60"]);
      expect(await older(db.storage, "bad")).toEqual({ v: 1, covered: ago(14), range: { from: ago(100), pos: null }, low: ago(100) });
    } finally { await db.close(); }
  });

  it("a stream that cannot be read now keeps its place, and the ones after it load", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const w = world([mail("m60", 60)], { streams: ["left", STREAM], closed: new Set(["left"]) });
      await runConnectorSync(db.storage, account(), deps(w));
      const r = await runConnectorSync(db.storage, account({ history_from: iso(100) }), deps(w));
      expect(r.error).toBeNull();
      expect(w.calls.map((c) => c.stream)).toEqual(["left", STREAM]);
      expect(await stored(db.storage)).toEqual(["m60"]);
      expect((await older(db.storage, "left"))!.range).toEqual({ from: ago(100), pos: null });
    } finally { await db.close(); }
  });

  it("live streams that use up the request allowance leave the older items a turn, and half of it at most", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      // Ten live streams of one request each, eight requests a run.
      const w = world([1, 2, 3, 4, 5, 6].map((i) => mail(`m${i}`, 20 + i)), { streams: Array.from({ length: 10 }, (_, i) => `s${i}`), pageSize: 1 });
      const asked: string[] = [];
      const d = (allowance: number): SyncDeps => {
        const base = deps(w);
        const token = { token: async () => "t", refresh: async () => "t" };
        const fetch = async () => Response.json({});
        const ask = async (client: ConnectorClient, what: string) => { asked.push(what); return client.get(`/v1/${what}`); };
        const { page, older: from } = base.adapter as SyncAdapter & { older: Required<NonNullable<SyncAdapter["older"]>> };
        return {
          ...base,
          client: () => new ConnectorClient({ origin: ORIGIN, tokenSource: token, fetch, maxRetries: 0, minSpacingMs: 0, sleep: async () => {}, requestAllowance: allowance }),
          adapter: {
            ...base.adapter,
            page: async (ctx) => (await ask(ctx.client, "live")).class === "ok" ? page.call(base.adapter, ctx) : { ok: true, items: [], checkpoint: null, done: false, spent: true },
            older: { ...from, page: async (ctx) => { await ask(ctx.client, "older"); return from.page(ctx); } },
          },
        };
      };
      while (olderFirst(w.now)) w.now += 15 * 60_000;
      await runConnectorSync(db.storage, account(), d(100));
      const year = account({ history_from: iso(365) });
      asked.length = 0;
      await runConnectorSync(db.storage, year, d(8));
      expect(asked).toEqual(Array(8).fill("live"));
      while (!olderFirst(w.now)) w.now += 15 * 60_000;
      asked.length = 0;
      await runConnectorSync(db.storage, year, d(8));
      expect(asked).toEqual([...Array(4).fill("live"), ...Array(4).fill("older")]);
      expect(await stored(db.storage)).toEqual(["m1", "m2", "m3", "m4"]);
    } finally { await db.close(); }
  });
});

describe("older cursors", () => {
  const cursor = { v: 1 as const, covered: ago(14), range: { from: ago(100), pos: "p" } };
  it("reads only cursors it wrote", () => {
    for (const bad of ["", "{}", JSON.stringify({ v: 2, covered: 1 }), JSON.stringify({ v: 1, covered: -1 }), JSON.stringify({ v: 1, covered: 8.64e15 + 1 }), JSON.stringify({ v: 1, covered: 1, low: "x" }), JSON.stringify({ v: 1, covered: 1, range: { from: "x", pos: null } })]) {
      expect(parseOlderCursor(bad)).toBeNull();
    }
    expect(parseOlderCursor(JSON.stringify(cursor))).toEqual(cursor);
  });
  it("remembers the earliest start a range ever had, whatever age deletes or a shorter choice drops", () => {
    const opened = nextRange({ v: 1, covered: ago(14), range: null }, ago(300));
    expect(opened.low).toBe(ago(300));
    expect(currentCursor(opened, ago(10), null).low).toBe(ago(300));
    expect(nextRange(currentCursor(opened, 0, ago(100)), ago(100))).toMatchObject({ range: { from: ago(100) }, low: ago(300) });
  });
  it("a moving keep edge does not start a running range over", () => {
    expect(nextRange(currentCursor(cursor, ago(90), ago(100)), ago(90))).toEqual(cursor);
    expect(currentCursor(cursor, ago(10), ago(100))).toEqual({ v: 1, covered: ago(10), range: null });
  });
  it("the chosen history never reaches past the keep time, and the account's own one wins", () => {
    const acc = (config: Record<string, unknown>) => ({ config });
    expect(historyLow(acc({}), "chat", {}, NOW)).toBeNull();
    expect(historyLow(acc({ history_from: iso(1000), retention_days: 30 }), "chat", {}, NOW)).toBe(ago(30) + DAY / 2);
    expect(historyLow(acc({ history_from: iso(1000), retention_days: 0 }), "chat", {}, NOW)).toBe(ago(1000));
    expect(accountKeepDays("mail", { gmail_retention_days: 90, retention_days: 30 })).toBe(90);
    expect(accountKeepDays("meeting", { gmail_retention_days: 90, retention_days: 30 })).toBe(30);
  });
  it("a turn of the older items comes round on every usual schedule", () => {
    for (const minutes of [15, 30, 60, 180, 360, 720, 1440]) {
      expect(Array.from({ length: 5 }, (_, i) => olderFirst(NOW + i * minutes * 60_000)).filter(Boolean)).toHaveLength(1);
    }
  });
});
