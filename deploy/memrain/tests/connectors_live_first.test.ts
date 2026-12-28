/**
 * New items first (core/connectors/sync-engine.ts, backfill.ts): loading what
 * is old can never use up the part of the day, of the run or of the bill that
 * new items need, whatever lane loads it, and a run that read everything new
 * is a good run although old items still wait.
 */
import { describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { getAccount } from "../src/core/connectors/accounts.ts";
import { liveItemsKept } from "../src/core/connectors/backfill.ts";
import { ConnectorClient } from "../src/core/connectors/client.ts";
import { runConnectorSync, type SyncAccount, type SyncAdapter, type SyncDeps, type SyncItem } from "../src/core/connectors/sync-engine.ts";
import { registerSource } from "../src/core/sources.ts";
import type { Storage } from "../src/core/storage.ts";
import { deterministicEmbed } from "./det-embed.ts";

const ACCOUNT_ID = "3c1d2e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const SOURCE = "conn-live-first";
const T0 = Date.parse("2026-12-27T00:30:00Z");
const HOUR = 3_600_000;

const item = (id: string): SyncItem => ({ externalId: id, version: "1", slug: `lf/acct/${id}`, type: "note", title: id, body: `Body of ${id}.` });

interface Mailbox {
  /** New items, in the order they arrived. */
  fresh: string[];
  /** Old items still to load beside them. */
  old: string[];
}

/** Streams whose one cursor holds both: `fresh` read so far, and the place in `old`. Every page names at most PAGE items. */
class Provider {
  readonly requests: string[] = [];
  constructor(readonly boxes: Record<string, Mailbox>, readonly pageSize = 10) {}

  adapter(): SyncAdapter {
    const at = (cursor: string | null): [number, number] => (cursor === null ? [0, 0] : JSON.parse(cursor) as [number, number]);
    return {
      streams: () => Object.keys(this.boxes),
      loadsOld: (_stream, cursor, page) => cursor !== null && page > 0,
      page: async ({ stream, cursor, page }) => {
        const box = this.boxes[stream]!;
        const [f, o] = at(cursor);
        const live = cursor === null || page === 0;
        this.requests.push(`${stream}:${live ? "new" : "old"}`);
        if (live) return { ok: true, items: box.fresh.slice(f).map(item), checkpoint: JSON.stringify([box.fresh.length, o]), done: o >= box.old.length };
        const to = Math.min(o + this.pageSize, box.old.length);
        return { ok: true, items: box.old.slice(o, to).map(item), checkpoint: JSON.stringify([f, to]), done: to >= box.old.length };
      },
    };
  }
}

const ids = (prefix: string, n: number): string[] => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

async function setup(storage: Storage): Promise<void> {
  await registerSource(storage.engine(), { id: SOURCE, kind: "other", pathPrefix: "lf/acct/" });
  // Synced before: its streams are past their first listing.
  await storage.engine().query(
    `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label, config) VALUES ($1, $2, 'test', 'admin:operator', 'owner@example.test', $3::text::jsonb)`,
    [ACCOUNT_ID, SOURCE, JSON.stringify({ backfill_done: { mail: "2026-11-01T00:00:00.000Z", chat: "2026-11-01T00:00:00.000Z" } })],
  );
}

async function run(storage: Storage, p: Provider, at: number, over: Partial<SyncAccount> = {}, deps: Partial<SyncDeps> = {}) {
  const row = (await getAccount(storage.engine(), ACCOUNT_ID))!;
  const account: SyncAccount = { id: ACCOUNT_ID, sourceId: SOURCE, provider: "test", enabled: true, status: "active", itemCapDaily: 100, spendCapUsdDaily: 1, config: row.config, ...over };
  return runConnectorSync(storage, account, {
    adapter: p.adapter(),
    tokenSource: async () => ({ token: async () => "t", refresh: async () => "t" }),
    client: (_a, tokenSource) => new ConnectorClient({ origin: "https://provider.test", tokenSource, fetch: async () => { throw new Error("no network"); } }),
    accounts: { markNeedsReconnect: async () => {} },
    embedFn: async (t: string) => deterministicEmbed(t),
    env: { MEMRAIN_CONNECTORS_ENABLED: "1" },
    holder: "test-worker",
    now: () => at,
    ...deps,
  });
}

const stored = async (storage: Storage, prefix: string): Promise<number> => Number((await storage.engine().query<{ n: number }>(
  `SELECT count(*)::int AS n FROM connector_items WHERE account_id = $1 AND external_id LIKE $2`, [ACCOUNT_ID, `${prefix}%`])).rows[0]!.n);

it("keeps a tenth of a cap for new items, at least one, and nothing of a cap of one", () => {
  expect([5000, 500, 100, 12, 2, 1].map(liveItemsKept)).toEqual([500, 50, 10, 1, 1, 0]);
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`new items first (${name})`, () => {
  // Value: protects=new items arrive all day while a long history loads, for a small and a large daily cap, across
  // runs and restarts; fails_when=old items count against the whole daily cap, or their count of the day is lost.
  for (const cap of [100, 500]) {
    it(`a long history never holds up new items under a daily cap of ${cap}, and goes on the next day`, async () => {
      const db = await open();
      try {
        await setup(db.storage);
        const p = new Provider({ mail: { fresh: ["n0"], old: ids("old", 2000) } });
        for (let h = 0; h < 4; h++) await run(db.storage, p, T0 + h * HOUR, { itemCapDaily: cap });
        const kept = liveItemsKept(cap);
        // The day's part for old items is spent, overshot by no more than the page it ended in.
        const loaded = await stored(db.storage, "old");
        expect(loaded).toBeGreaterThanOrEqual(cap - kept - 1);
        expect(loaded).toBeLessThan(cap - kept + 10);

        p.requests.length = 0;
        p.boxes.mail!.fresh.push("n1", "n2");
        const late = await run(db.storage, p, T0 + 15 * HOUR, { itemCapDaily: cap });
        expect(await stored(db.storage, "n")).toBe(3);
        expect(p.requests).toEqual(["mail:new"]);
        // Everything new was read: a good run, whose old items wait.
        expect(late).toMatchObject({ status: "success", stop_reason: "backfill_deferred" });
        const idle = await run(db.storage, p, T0 + 16 * HOUR, { itemCapDaily: cap });
        expect(idle).toMatchObject({ status: "nothing_new", stop_reason: "backfill_deferred" });

        await run(db.storage, p, T0 + 25 * HOUR, { itemCapDaily: cap });
        expect(await stored(db.storage, "old")).toBeGreaterThan(loaded);
      } finally { await db.close(); }
    });
  }

  it("a page of old items that went over their part takes nothing from the new ones", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const p = new Provider({ mail: { fresh: ["n0"], old: ids("old", 500) } }, 60);
      await run(db.storage, p, T0);
      expect(await stored(db.storage, "old")).toBe(120);
      p.boxes.mail!.fresh.push(...ids("late", 9));
      await run(db.storage, p, T0 + HOUR);
      expect(await stored(db.storage, "late")).toBe(9);
      // The part kept for new items has an end too.
      p.boxes.mail!.fresh.push("more");
      expect(await run(db.storage, p, T0 + 2 * HOUR)).toMatchObject({ status: "partial", stop_reason: "item_cap_reached" });
      expect(await stored(db.storage, "more")).toBe(0);
    } finally { await db.close(); }
  });

  // Value: protects=the new part of every stream is read before any old part; fails_when=the streams run one after the other whole.
  it("reads what is new in every stream before anything old", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const p = new Provider({ mail: { fresh: ["n0"], old: ids("old", 40) }, chat: { fresh: ["n1"], old: ids("oldchat", 5) } });
      const r = await run(db.storage, p, T0, {}, { env: { MEMRAIN_CONNECTORS_ENABLED: "1", MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "12" } });
      expect(p.requests).toEqual(["mail:new", "chat:new", "mail:old"]);
      expect(r).toMatchObject({ status: "success", stop_reason: "backfill_deferred" });
    } finally { await db.close(); }
  });

  // Value: protects=a first listing that fills the account's day leaves its other streams their new items; why_new=the
  // backfill caps (2,000 a day) are larger than a small account's cap; fails_when=they are not cut to the account's own part.
  it("a first listing leaves the kept part of a small account cap to the other streams", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const p = new Provider({ mail: { fresh: ["n0"], old: [] }, files: { fresh: [], old: ids("f", 300) } });
      const adapter = p.adapter();
      const deps = { adapter: { ...adapter, loadsOld: (stream: string) => stream === "files" } };
      for (let h = 0; h < 3; h++) await run(db.storage, p, T0 + h * HOUR, {}, deps);
      expect(await stored(db.storage, "f")).toBe(90);
      p.boxes.mail!.fresh.push("n1");
      await run(db.storage, p, T0 + 12 * HOUR, {}, deps);
      expect(await stored(db.storage, "n")).toBe(2);
    } finally { await db.close(); }
  });

  it("old items leave new ones a part of the dollar cap too", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const p = new Provider({ mail: { fresh: ["n0"], old: ids("old", 40) } });
      // As many cents as items stored: 95 already spent today of a dollar.
      await db.storage.engine().query(
        `INSERT INTO mcp_spend_log (client_id, operation, spend_cents, created_at) VALUES ($1, 'embed', 95, $2)`,
        [`connector:${ACCOUNT_ID}`, new Date(T0 - 60_000)]);
      const r = await run(db.storage, p, T0);
      expect(await stored(db.storage, "n")).toBe(1);
      expect(await stored(db.storage, "old")).toBe(0);
      expect(r).toMatchObject({ status: "success", stop_reason: "backfill_deferred" });
    } finally { await db.close(); }
  });

  it("a failure among the new items is still a failure, whatever the old ones did", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const p = new Provider({ mail: { fresh: ["n0"], old: ids("old", 200) }, chat: { fresh: [], old: [] } });
      const adapter = p.adapter();
      const page: SyncAdapter["page"] = async (ctx) => ctx.stream === "chat"
        ? { ok: false, response: { class: "server_error", status: 500, body: null, next: null, error: "http 500" } }
        : adapter.page(ctx);
      const r = await run(db.storage, p, T0, {}, { adapter: { ...adapter, page } });
      expect(r).toMatchObject({ status: "partial", stop_reason: "fetch_failed" });
    } finally { await db.close(); }
  });
});
