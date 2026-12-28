/**
 * The gentle first sync: a stream still in its first listing takes the
 * smaller backfill caps per run and per day and resumes where it stopped;
 * once its listing completes it is marked done and keeps the normal caps; a
 * long job queue defers backfill items while a stream past its first listing,
 * and a deletion it reports, still go through.
 */
import { describe, expect, it, spyOn } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { getPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { ConnectorClient } from "../src/core/connectors/client.ts";
import { getAccount, setAccountConfig } from "../src/core/connectors/accounts.ts";
import { BACKFILL_DONE_KEY, BACKFILL_LAST_KEY, backfillLimits, markBackfill } from "../src/core/connectors/backfill.ts";
import { runConnectorSync, type SyncAccount, type SyncAdapter, type SyncDeps } from "../src/core/connectors/sync-engine.ts";
import { googleDriveAdapter } from "../src/core/connectors/google/drive.ts";
import { microsoftDriveAdapter } from "../src/core/connectors/microsoft/drive.ts";
import { readCursor, writeCursor } from "../src/core/connectors/sync-store.ts";
import { deterministicEmbed } from "./det-embed.ts";
import type { Storage } from "../src/core/storage.ts";

const ACCOUNT_ID = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";
const SOURCE = "conn-backfill";
const FILES = "files";
const MAIL = "mail";
const PAGE = 2;

/**
 * An in-memory provider: each stream lists its items in order, `PAGE` (or the
 * run's `perRun`, when smaller) at a time; the cursor is the offset reached.
 * A stream's deletions are reported once, on its first page of a run.
 */
class Provider {
  readonly listed: Record<string, string[]> = { [FILES]: [], [MAIL]: [] };
  readonly deletions: Record<string, string[]> = { [FILES]: [], [MAIL]: [] };
  readonly requests: string[] = [];
  order: string[] = [FILES, MAIL];
  /** A page size fixed by the provider whatever the budget, like a stored Graph nextLink. */
  fixedPage: number | null = null;

  adapter(): SyncAdapter {
    return {
      streams: () => [...this.order],
      page: async ({ stream, cursor, page, budget }) => {
        this.requests.push(`${stream}@${cursor ?? 0}`);
        const from = cursor === null ? 0 : Number(cursor);
        const size = this.fixedPage ?? Math.min(PAGE, budget?.perRun ?? PAGE);
        const ids = this.listed[stream]!.slice(from, from + size);
        const to = from + ids.length;
        const deletions = page === 0 ? this.deletions[stream]!.splice(0) : [];
        return {
          ok: true,
          items: ids.map((id) => ({ externalId: id, version: "1", slug: `bf/acct/${id}`, type: "note", title: id, body: `Body of ${id}.` })),
          deletions,
          checkpoint: String(to),
          done: to >= this.listed[stream]!.length,
        };
      },
    };
  }
}

function account(config: Record<string, unknown> = {}): SyncAccount {
  return { id: ACCOUNT_ID, sourceId: SOURCE, provider: "test", enabled: true, status: "active", itemCapDaily: 5000, spendCapUsdDaily: 1, config };
}

/** The account as the runtime would load it: its stored config, backfill marks included. */
async function stored(storage: Storage): Promise<SyncAccount> {
  return account((await getAccount(storage.engine(), ACCOUNT_ID))!.config);
}

function deps(provider: Provider, env: Record<string, string>, deleted: string[] = []): SyncDeps {
  return {
    adapter: provider.adapter(),
    tokenSource: async () => ({ token: async () => "t", refresh: async () => "t" }),
    client: (_a, tokenSource) => new ConnectorClient({
      origin: "https://provider.test",
      tokenSource,
      fetch: async () => {
        throw new Error("the in-memory provider asks no network");
      },
    }),
    accounts: { markNeedsReconnect: async () => {} },
    onUpstreamDelete: async (_s, item) => void deleted.push(item.externalId),
    embedFn: async (t: string) => deterministicEmbed(t),
    env: { MEMRAIN_CONNECTORS_ENABLED: "1", ...env },
    holder: "test-worker",
  };
}

async function setup(storage: Storage): Promise<void> {
  await registerSource(storage.engine(), { id: SOURCE, kind: "other", pathPrefix: "bf/acct/" });
  await storage.engine().query(
    `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label) VALUES ($1, $2, 'test', 'admin:operator', 'owner@example.test')`,
    [ACCOUNT_ID, SOURCE],
  );
}

async function queueJobs(storage: Storage, n: number, kind: string): Promise<void> {
  for (let i = 0; i < n; i++) {
    await storage.engine().query(`INSERT INTO jobs (id, kind, status) VALUES ($1, $2, 'pending')`, [`${kind}:${i}`, kind]);
  }
}

const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

describe("backfill limits", () => {
  it("default to 100 items a run, 2,000 a day and a queue of 300", () => {
    expect(backfillLimits({})).toEqual({ perRun: 100, perDay: 2000, queue: 300 });
    expect(backfillLimits({ MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "0", MEMRAIN_CONNECTOR_BACKPRESSURE_QUEUE: "x" }))
      .toEqual({ perRun: 100, perDay: 2000, queue: 300 });
  });
});

describe("drive adapters' first listing", () => {
  const acct = account();
  it("Google Drive: only the initial full listing, never the change feed or a relist", () => {
    const a = googleDriveAdapter(acct);
    const c = (over: object) => JSON.stringify({ v: 1, mode: "full", token: "t1", pageToken: "p2", since: null, listedAt: null, incomplete: false, ...over });
    expect(a.firstListing?.(c({}))).toBe(true);
    expect(a.firstListing?.(c({ mode: "delta", pageToken: null, listedAt: "2026-11-20T00:00:00.000Z" }))).toBe(false);
    expect(a.firstListing?.(c({ since: "2026-11-20T00:00:00.000Z" }))).toBe(false);
    expect(a.firstListing?.("not a cursor")).toBe(false);
  });
  it("OneDrive/SharePoint: only the first full round, never a deltaLink or a replacing round", () => {
    const a = microsoftDriveAdapter(acct);
    const c = (over: object) => JSON.stringify({ v: 1, link: "/v1.0/me/drive/root/delta?token=abc", full: true, since: null, listedAt: null, incomplete: false, ...over });
    expect(a.firstListing?.(c({}))).toBe(true);
    expect(a.firstListing?.(c({ full: false, listedAt: "2026-11-20T00:00:00.000Z" }))).toBe(false);
    expect(a.firstListing?.(c({ since: "2026-11-20T00:00:00.000Z" }))).toBe(false);
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`connector backfill (${name})`, () => {
  it("paces a first listing per run, resumes where it stopped, and lifts the cap once the listing completes", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const e = db.storage.engine();
      const p = new Provider();
      p.listed[FILES] = ids("f", 10);
      const env = { MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "4", MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY: "100" };

      const first = await runConnectorSync(db.storage, await stored(db.storage), deps(p, env));
      expect(first).toMatchObject({ status: "partial", stop_reason: "item_cap_reached" });
      expect(first.counts.items).toBe(4);
      expect(await readCursor(e, ACCOUNT_ID, FILES)).toBe("4");
      // Every backfilling stream gets a share of the run's backfill cap: the empty mail stream finishes at once
      // and leaves its share to the files.
      expect(p.requests).toContain("mail@0");
      expect(Object.keys((await stored(db.storage)).config![BACKFILL_DONE_KEY] as object)).toEqual([MAIL]);

      const second = await runConnectorSync(db.storage, await stored(db.storage), deps(p, env));
      expect(second.counts.items).toBe(4);
      expect(p.requests).toContain("files@4");
      expect(await readCursor(e, ACCOUNT_ID, FILES)).toBe("8");

      const third = await runConnectorSync(db.storage, await stored(db.storage), deps(p, env));
      expect(third).toMatchObject({ status: "success", stop_reason: null });
      expect(third.counts.items).toBe(2);
      expect(Object.keys((await stored(db.storage)).config![BACKFILL_DONE_KEY] as object).sort()).toEqual([FILES, MAIL]);
      for (const id of ids("f", 10)) expect(await getPage(db.storage, `bf/acct/${id}`)).not.toBeNull();

      // Past its first listing the stream takes the normal per-run cap, not the backfill one.
      p.listed[FILES].push(...ids("g", 6));
      const steady = await runConnectorSync(db.storage, await stored(db.storage), deps(p, env));
      expect(steady).toMatchObject({ status: "success", stop_reason: null });
      expect(steady.counts.items).toBe(6);
    } finally { await db.close(); }
  });

  // Value: protects=the run's backfill cap is shared across an account's backfilling streams, so a large first
  // stream (OneDrive) never starves the others (SharePoint libraries), and a stream that needs less leaves its share
  // to the rest; fails_when=the cap is spent stream by stream in order, or a share is lost when a stream finishes.
  it("shares the run's backfill cap across backfilling streams, so a large first stream starves none", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const e = db.storage.engine();
      const p = new Provider();
      p.order = [FILES, "lib-a", "lib-b"];
      p.listed[FILES] = ids("f", 30);
      p.listed["lib-a"] = ids("a", 6);
      p.listed["lib-b"] = ids("b", 1);
      p.deletions["lib-a"] = [];
      p.deletions["lib-b"] = [];
      const env = { MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "8", MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY: "100" };

      const first = await runConnectorSync(db.storage, await stored(db.storage), deps(p, env));
      expect(first).toMatchObject({ status: "partial", stop_reason: "item_cap_reached" });
      // Shares of 3, 2 and 2 (pages are settled whole, so files overshoots by one); lib-b needed one item and its
      // share went back to the others in a second pass, one more page, settled whole.
      expect(first.counts.items).toBe(9);
      expect(await readCursor(e, ACCOUNT_ID, FILES)).toBe("6");
      expect(await readCursor(e, ACCOUNT_ID, "lib-a")).toBe("2");
      expect(await readCursor(e, ACCOUNT_ID, "lib-b")).toBe("1");
      expect(Object.keys((await stored(db.storage)).config![BACKFILL_DONE_KEY] as object)).toEqual(["lib-b"]);
      // One entry per stream in the run's record, however many passes it took.
      expect(first.streams.map((s) => s.stream)).toEqual([FILES, "lib-a", "lib-b"]);

      const second = await runConnectorSync(db.storage, await stored(db.storage), deps(p, env));
      expect(second.counts.items).toBe(8);
      expect(await readCursor(e, ACCOUNT_ID, FILES)).toBe("10");
      expect(await readCursor(e, ACCOUNT_ID, "lib-a")).toBe("6");
    } finally { await db.close(); }
  });

  // Value: protects=the turn order of backfilling streams rotates across runs, so when the first streams' whole
  // pages spend the run's cap, the later ones are first next time; fails_when=every run starts with the same
  // stream and a later one never gets a page.
  it("rotates which backfilling stream goes first, so every one is served within as many runs as there are streams", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const e = db.storage.engine();
      const p = new Provider();
      const libs = ["l1", "l2", "l3", "l4", "l5", "l6"];
      p.order = libs;
      for (const l of libs) {
        p.listed[l] = ids(`${l}-`, 40);
        p.deletions[l] = [];
      }
      // A page of 4 against shares of 1: two streams spend the run's cap of 6.
      p.fixedPage = 4;
      const env = { MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "6", MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY: "1000" };
      for (let run = 0; run < libs.length; run++) await runConnectorSync(db.storage, await stored(db.storage), deps(p, env));
      for (const l of libs) expect(Number(await readCursor(e, ACCOUNT_ID, l))).toBeGreaterThan(0);
    } finally { await db.close(); }
  });

  // Value: protects=a busy finished stream ahead of the first listings leaves them the backfill cap out of the run
  // cap every run, and keeps the rest; fails_when=its delta fills the run cap and the first listings never start.
  it("keeps the backfill share out of the run cap, so a busy finished stream never starves the first listings", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const e = db.storage.engine();
      await setAccountConfig(e, ACCOUNT_ID, { [BACKFILL_DONE_KEY]: { [MAIL]: "2026-11-01T00:00:00.000Z" } });
      const p = new Provider();
      p.order = [MAIL, "lib-a", "lib-b"];
      p.listed[MAIL] = ids("m", 100);
      for (const l of ["lib-a", "lib-b"]) {
        p.listed[l] = ids(`${l}-`, 20);
        p.deletions[l] = [];
      }
      const env = { MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "10", MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "4", MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY: "1000" };
      const first = await runConnectorSync(db.storage, await stored(db.storage), deps(p, env));
      expect(first.counts.items).toBe(10);
      expect(await readCursor(e, ACCOUNT_ID, MAIL)).toBe("6");
      expect(await readCursor(e, ACCOUNT_ID, "lib-a")).toBe("2");
      expect(await readCursor(e, ACCOUNT_ID, "lib-b")).toBe("2");
      await runConnectorSync(db.storage, await stored(db.storage), deps(p, env));
      expect(await readCursor(e, ACCOUNT_ID, MAIL)).toBe("12");
      expect(await readCursor(e, ACCOUNT_ID, "lib-a")).toBe("4");
      expect(await readCursor(e, ACCOUNT_ID, "lib-b")).toBe("4");
    } finally { await db.close(); }
  });

  // Value: protects=the turns follow stream ids, so when the stream served last is gone the next id goes first, not
  // the first stream again; fails_when=a vanished last stream resets the rotation and the same stream is always first.
  it("starts after the last served stream by id, even when that stream is gone", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const e = db.storage.engine();
      await setAccountConfig(e, ACCOUNT_ID, { [BACKFILL_LAST_KEY]: "l2" });
      const p = new Provider();
      p.order = ["l1", "l3"];
      for (const l of p.order) {
        p.listed[l] = ids(`${l}-`, 20);
        p.deletions[l] = [];
      }
      // A page of 4 spends the run's cap of 4: only the stream that goes first is served.
      p.fixedPage = 4;
      const env = { MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "4", MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY: "1000" };
      await runConnectorSync(db.storage, await stored(db.storage), deps(p, env));
      expect(await readCursor(e, ACCOUNT_ID, "l3")).toBe("4");
      expect(await readCursor(e, ACCOUNT_ID, "l1")).toBeNull();
      // And the turn passes on, wrapping round to the lowest id.
      await runConnectorSync(db.storage, await stored(db.storage), deps(p, env));
      expect(await readCursor(e, ACCOUNT_ID, "l1")).toBe("4");
    } finally { await db.close(); }
  });

  it("stops a first listing at the daily backfill cap while a finished stream keeps syncing", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const p = new Provider();
      p.listed[FILES] = ids("f", 10);
      const env = { MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "4", MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY: "6" };
      await setAccountConfig(db.storage.engine(), ACCOUNT_ID, { [BACKFILL_DONE_KEY]: { [MAIL]: "2026-11-01T00:00:00.000Z" } });

      expect((await runConnectorSync(db.storage, await stored(db.storage), deps(p, env))).counts.items).toBe(4);
      const second = await runConnectorSync(db.storage, await stored(db.storage), deps(p, env));
      expect(second).toMatchObject({ stop_reason: "item_cap_reached" });
      expect(second.counts.items).toBe(2);
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, FILES)).toBe("6");

      p.listed[MAIL] = ["m0"];
      p.requests.length = 0;
      const third = await runConnectorSync(db.storage, await stored(db.storage), deps(p, env));
      expect(third).toMatchObject({ status: "partial", stop_reason: "item_cap_reached" });
      // The day's backfill is spent: the first listing is not asked for, the finished stream is.
      expect(p.requests).toEqual(["mail@0"]);
      expect(await getPage(db.storage, "bf/acct/m0")).not.toBeNull();
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, FILES)).toBe("6");
    } finally { await db.close(); }
  });

  it("counts only first-listing items against the backfill caps: a busy finished stream never starves a new one", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      await setAccountConfig(db.storage.engine(), ACCOUNT_ID, { [BACKFILL_DONE_KEY]: { [MAIL]: "2026-11-01T00:00:00.000Z" } });
      const p = new Provider();
      p.order = [MAIL, FILES];
      p.listed[FILES] = ids("f", 10);
      p.listed[MAIL] = ids("m", 6);
      const env = { MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "4", MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY: "5" };

      const first = await runConnectorSync(db.storage, await stored(db.storage), deps(p, env));
      // Six steady items first, then the new stream still gets its whole run cap.
      expect(first.counts.items).toBe(10);
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, FILES)).toBe("4");

      p.listed[MAIL]!.push(...ids("n", 6));
      const second = await runConnectorSync(db.storage, await stored(db.storage), deps(p, env));
      // The day's backfill cap counts first-listing items only: one left of five, so one more page.
      expect(second.counts.items).toBe(8);
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, FILES)).toBe("6");
    } finally { await db.close(); }
  });

  it("processes a fetched page whole when it is larger than the backfill budget left, and counts the overshoot", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const p = new Provider();
      p.fixedPage = 3;
      p.listed[FILES] = ids("f", 12);
      const env = { MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "4", MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY: "7" };
      const first = await runConnectorSync(db.storage, await stored(db.storage), deps(p, env));
      // One item of budget left before the second page: it is fetched and settled whole.
      expect(first.counts.items).toBe(6);
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, FILES)).toBe("6");
      // Six of the day's seven are spent: one more page, then the day is over.
      const second = await runConnectorSync(db.storage, await stored(db.storage), deps(p, env));
      expect(second.counts.items).toBe(3);
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, FILES)).toBe("9");
      const third = await runConnectorSync(db.storage, await stored(db.storage), deps(p, env));
      expect(third.counts.items).toBe(0);
    } finally { await db.close(); }
  });

  it("processes a fetched page whole past the run's own item cap, so a stored continuation never stalls", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      await setAccountConfig(db.storage.engine(), ACCOUNT_ID, { [BACKFILL_DONE_KEY]: { [MAIL]: "2026-11-01T00:00:00.000Z", [FILES]: "2026-11-01T00:00:00.000Z" } });
      const p = new Provider();
      p.order = [MAIL, FILES];
      p.fixedPage = 4;
      p.listed[MAIL] = ids("m", 4);
      p.listed[FILES] = ids("f", 8);
      await writeCursor(db.storage.engine(), ACCOUNT_ID, FILES, "0");
      const r = await runConnectorSync(db.storage, await stored(db.storage), deps(p, { MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "5" }));
      // Mail used four of five; the files page of four is still settled whole, then the run stops.
      expect(p.requests).toEqual(["mail@0", "files@0"]);
      expect(r).toMatchObject({ status: "partial", stop_reason: "item_cap_reached" });
      expect(r.counts.items).toBe(8);
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, FILES)).toBe("4");
    } finally { await db.close(); }
  });

  it("keeps a marker another run wrote after this run's account was loaded", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const p = new Provider();
      const loaded = await stored(db.storage);
      await setAccountConfig(db.storage.engine(), ACCOUNT_ID, { [BACKFILL_DONE_KEY]: { other: "2026-11-01T00:00:00.000Z" } });
      await runConnectorSync(db.storage, loaded, deps(p, {}));
      const done = (await stored(db.storage)).config![BACKFILL_DONE_KEY] as Record<string, string>;
      expect(Object.keys(done).sort()).toEqual([FILES, MAIL, "other"]);
    } finally { await db.close(); }
  });

  it("marks two streams at once without losing either", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const e = db.storage.engine();
      const at = new Date("2026-11-29T00:00:00.000Z");
      await Promise.all([markBackfill(e, ACCOUNT_ID, BACKFILL_DONE_KEY, "a", at), markBackfill(e, ACCOUNT_ID, BACKFILL_DONE_KEY, "b", at)]);
      expect((await stored(db.storage)).config![BACKFILL_DONE_KEY]).toEqual({ a: at.toISOString(), b: at.toISOString() });
    } finally { await db.close(); }
  });

  it("treats a stream synced before the upgrade (a cursor, no mark) as past its first listing, even under queue pressure", async () => {
    const db = await open();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await setup(db.storage);
      const p = new Provider();
      p.listed[MAIL] = ["m0", "m1", "m2", "m3", "m4", "m5"];
      // Synced before the upgrade: a cursor past m0 and its page, and no backfill mark at all.
      await runConnectorSync(db.storage, account({ [BACKFILL_DONE_KEY]: { [MAIL]: "2026-11-01T00:00:00.000Z" } }), deps(p, {}));
      await db.storage.engine().query(`UPDATE connector_accounts SET config = '{}'::jsonb WHERE id = $1`, [ACCOUNT_ID]);
      await db.storage.engine().query(`DELETE FROM connector_cursors WHERE account_id = $1 AND stream = $2`, [ACCOUNT_ID, FILES]);
      p.listed[MAIL].push("m6", "m7", "m8", "m9", "m10");
      p.deletions[MAIL] = ["m0"];
      await queueJobs(db.storage, 5, "page_mirror");
      const env = { MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "2", MEMRAIN_CONNECTOR_BACKPRESSURE_QUEUE: "3" };
      p.requests.length = 0;
      const deleted: string[] = [];
      const r = await runConnectorSync(db.storage, await stored(db.storage), deps(p, env, deleted));
      // Neither deferred nor paced: all five new items (more than the backfill cap) and the deletion go through.
      expect(p.requests[0]).toBe("mail@6");
      expect(p.requests.every((q) => q.startsWith("mail@"))).toBe(true);
      expect(r.counts.items).toBe(5);
      expect(deleted).toEqual(["m0"]);
      // The empty files stream has no cursor: it is a first listing, deferred.
      expect(r.stop_reason).toBe("backfill_deferred");
    } finally {
      warn.mockRestore();
      await db.close();
    }
  });

  it("keeps pacing a first listing that was already under way at the upgrade, by the adapter's own cursor", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const p = new Provider();
      p.listed[FILES] = ids("f", 10);
      const adapter = { ...p.adapter(), firstListing: (cursor: string) => Number(cursor) < p.listed[FILES]!.length };
      await writeCursor(db.storage.engine(), ACCOUNT_ID, FILES, "2");
      const r = await runConnectorSync(db.storage, account(), { ...deps(p, { MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "4" }), adapter });
      expect(r.counts.items).toBe(4);
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, FILES)).toBe("6");
    } finally { await db.close(); }
  });

  it("defers backfill items while the job queue is long, still syncing a finished stream and its deletions", async () => {
    const db = await open();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await setup(db.storage);
      const p = new Provider();
      p.listed[FILES] = ids("f", 10);
      p.listed[MAIL] = ["m0"];
      const env = { MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "4", MEMRAIN_CONNECTOR_BACKPRESSURE_QUEUE: "3" };
      await setAccountConfig(db.storage.engine(), ACCOUNT_ID, { [BACKFILL_DONE_KEY]: { [MAIL]: "2026-11-01T00:00:00.000Z" } });
      // A first run, before the queue grew: two files and the mail item are stored.
      await runConnectorSync(db.storage, await stored(db.storage), deps(p, { ...env, MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "2" }));
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, FILES)).toBe("2");

      // Queued connector runs are not load: they never defer a backfill.
      await queueJobs(db.storage, 5, "connector_sync");
      p.listed[MAIL].push("m1");
      p.deletions[MAIL] = ["m0"];
      await queueJobs(db.storage, 5, "page_mirror");
      p.requests.length = 0;
      const deleted: string[] = [];
      const deferred = await runConnectorSync(db.storage, await stored(db.storage), deps(p, env, deleted));
      expect(deferred).toMatchObject({ status: "partial", stop_reason: "backfill_deferred" });
      expect(p.requests).toEqual(["mail@1"]);
      expect(await getPage(db.storage, "bf/acct/m1")).not.toBeNull();
      expect(deleted).toEqual(["m0"]);
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, FILES)).toBe("2");
      expect(warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("connector backfill deferred: queue 5"))).toHaveLength(1);

      // The queue drained: the listing resumes where it stopped.
      await db.storage.engine().query(`UPDATE jobs SET status = 'succeeded' WHERE kind = 'page_mirror'`);
      p.requests.length = 0;
      const resumed = await runConnectorSync(db.storage, await stored(db.storage), deps(p, env));
      expect(resumed.counts.items).toBe(4);
      // What is new first, then the listing.
      expect(p.requests.slice(0, 2)).toEqual(["mail@2", "files@2"]);
      expect(await readCursor(db.storage.engine(), ACCOUNT_ID, FILES)).toBe("6");
    } finally {
      warn.mockRestore();
      await db.close();
    }
  });
});
