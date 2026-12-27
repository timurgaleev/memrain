/**
 * The connector template (src/core/connectors/_template/adapter.ts) through the
 * real sync engine against a fake API: a first listing that pages and lands on
 * a change cursor, a delta that rewrites only what changed, a deletion event
 * that deletes, a full relisting with an entry it could not describe that
 * deletes nothing and lists again a day later, a change page that does not
 * say whether more follow failing whole, a relisting started only by
 * the provider's expired-cursor answer, a 404 that never deletes, a file a
 * relisting did not name deleted only once its own id answers 404 while the
 * drive can be read, and a cursor that moves only past a page whose items all
 * settled.
 *
 * Copy this file with the adapter and replace the fake API with the
 * provider's recorded responses; keep every case.
 */
import { describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { getPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { ConnectorClient } from "../src/core/connectors/client.ts";
import { readCursor } from "../src/core/connectors/sync-store.ts";
import { runConnectorSync, type SyncAccount, type SyncDeps } from "../src/core/connectors/sync-engine.ts";
import { driveFileSlug } from "../src/core/connectors/render.ts";
import { parseTemplateCursor, templateAdapter, TEMPLATE_ITEM_PREFIX, TEMPLATE_STREAM } from "../src/core/connectors/_template/adapter.ts";
import type { Storage } from "../src/core/storage.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { fakeClock } from "./github-recorded.ts";

const ORIGIN = ["https://api", "template", "test"].join(".");
const ACCOUNT_ID = "4b1d6f2e-8c3a-4e5f-9a0b-1c2d3e4f5a6b";
const SOURCE = "files";
const LABEL = "owner@example.test";
// Assembled at run time: a token shape must not sit in the source.
const TOKEN = ["template", "access", "token"].join("-");
// Two items per listing page, so the first listing takes more than one request.
const ENV = { MEMRAIN_CONNECTORS_ENABLED: "1", MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "2" };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

type Json = Record<string, unknown>;

interface World {
  /** The provider's files as a listing returns them, with their text. */
  files: Map<string, { entry: Json; text: string }>;
  /** Raw entries a listing appends after the files (one it cannot describe). */
  listingExtra: Json[];
  /** The change cursor a listing's last page hands out. */
  latest: string;
  /** Change pages by cursor; a cursor with none answers an empty page. */
  changes: Map<string, { changes: Json[]; next: string; hasMore?: boolean; noHasMore?: true }>;
  /** Cursors the provider says are gone. */
  expired: Set<string>;
  /** Cursors the change feed answers with this status instead (an outage, a 404). */
  failing: Map<string, number>;
  /** Files whose content answers 404 while the feed still lists them. */
  unreadable: Set<string>;
  /** Files the listing leaves out though they are there. */
  unlisted: Set<string>;
  /** What a file asked for by its id answers instead. */
  byId: Map<string, () => Response>;
  requests: Array<{ method: string; url: string }>;
}

const file = (id: string, modified = "2026-11-01T09:00:00Z", extra: Json = {}): Json =>
  ({ id, type: "file", name: `${id}.txt`, modified, size: 64, ...extra });

function world(): World {
  const w: World = { files: new Map(), listingExtra: [], latest: "c1", changes: new Map(), expired: new Set(), failing: new Map(), unreadable: new Set(), unlisted: new Set(), byId: new Map(), requests: [] };
  w.files.set("dir", { entry: { id: "dir", type: "folder", name: "Projects" }, text: "" });
  for (const id of ["a", "b", "c"]) w.files.set(id, { entry: file(id), text: `Notes of ${id}.` });
  return w;
}

function fakeApi(w: World) {
  return async (raw: string, init: RequestInit): Promise<Response> => {
    const url = new URL(raw);
    w.requests.push({ method: init.method ?? "GET", url: raw });
    if (new Headers(init.headers).get("authorization") !== `Bearer ${TOKEN}`) return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
    const content = /^\/v1\/files\/([^/]+)\/content$/.exec(url.pathname);
    if (content) {
      const id = decodeURIComponent(content[1]!);
      const f = w.files.get(id);
      if (f === undefined || w.unreadable.has(id)) return Response.json({ error: { code: "not_found" } }, { status: 404 });
      return new Response(f.text, { status: 200, headers: { "content-type": "application/octet-stream" } });
    }
    const one = /^\/v1\/files\/([^/]+)$/.exec(url.pathname);
    if (one) {
      const id = decodeURIComponent(one[1]!);
      const entry = w.files.get(id)?.entry;
      return w.byId.get(id)?.() ?? (entry === undefined ? Response.json({ error: { code: "not_found" } }, { status: 404 }) : Response.json(entry));
    }
    const limit = Number(url.searchParams.get("limit"));
    if (url.pathname === "/v1/files") {
      const all = [...[...w.files.values()].map((f) => f.entry).filter((e) => !w.unlisted.has(String(e.id))), ...w.listingExtra];
      const offset = Number(url.searchParams.get("page_token") ?? "0");
      const end = offset + limit;
      return Response.json({ files: all.slice(offset, end), ...(end < all.length ? { next_page_token: String(end) } : { changes_cursor: w.latest }) });
    }
    if (url.pathname === "/v1/changes") {
      const cursor = url.searchParams.get("cursor") ?? "";
      if (w.expired.has(cursor)) return Response.json({ error: { code: "cursor_expired" } }, { status: 410 });
      const status = w.failing.get(cursor);
      if (status !== undefined) return Response.json({ error: { code: "unavailable" } }, { status });
      const page = w.changes.get(cursor) ?? { changes: [], next: cursor };
      return Response.json({ changes: page.changes, next_cursor: page.next, ...(page.noHasMore ? {} : { has_more: page.hasMore === true }) });
    }
    return Response.json({ error: { code: "not_found" } }, { status: 404 });
  };
}

const account: SyncAccount = {
  id: ACCOUNT_ID, sourceId: SOURCE, provider: "template", enabled: true, status: "active", itemCapDaily: 5000, spendCapUsdDaily: 1, accountLabel: LABEL,
};

interface Harness {
  run(): ReturnType<typeof runConnectorSync>;
  deleted: string[];
  clock: ReturnType<typeof fakeClock>;
}

function harness(storage: Storage, w: World): Harness {
  const clock = fakeClock(Date.parse("2026-11-30T09:00:00Z"));
  const deleted: string[] = [];
  const deps: SyncDeps = {
    adapter: templateAdapter(account, { engine: storage.engine(), env: ENV, now: clock.now }),
    tokenSource: async () => ({ token: async () => TOKEN, refresh: async () => TOKEN }),
    client: (_a, tokenSource) => new ConnectorClient({ origin: ORIGIN, tokenSource, fetch: fakeApi(w), now: clock.now, sleep: clock.sleep, maxRetries: 0, maxWaitMs: 1_000 }),
    accounts: { markNeedsReconnect: async () => {} },
    onUpstreamDelete: async (_s, item) => void deleted.push(item.externalId),
    embedFn: async (t: string) => deterministicEmbed(t),
    env: ENV,
    now: clock.now,
    holder: "test-worker",
  };
  return {
    deleted,
    clock,
    run: () => {
      // Each run an hour after the last, past the reconcile's clock margin.
      clock.advance(HOUR);
      return runConnectorSync(storage, account, deps);
    },
  };
}

async function setup(storage: Storage): Promise<void> {
  await registerSource(storage.engine(), { id: SOURCE, kind: "drive", pathPrefix: "drive/" });
  await storage.engine().query(
    `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label) VALUES ($1, $2, 'template', 'admin:operator', $3)`,
    [ACCOUNT_ID, SOURCE, LABEL],
  );
}

const slugOf = (id: string) => driveFileSlug({ service: "google_drive", accountLabel: LABEL }, `${TEMPLATE_ITEM_PREFIX}${id}`);
const cursorOf = async (storage: Storage) => parseTemplateCursor(await readCursor(storage.engine(), ACCOUNT_ID, TEMPLATE_STREAM));

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`connector template (${name})`, () => {
  it("lists every file on the first run, page by page, and rests on the change cursor", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const w = world();
      const r = await harness(db.storage, w).run();
      expect(r.status).toBe("success");
      expect(r.counts).toMatchObject({ pages_written: 3, items_failed: 0 });
      // The folder is left out; the listing paged at the backfill size.
      expect(w.requests.filter((q) => q.url.includes("/v1/files?")).map((q) => q.url)).toEqual([
        `${ORIGIN}/v1/files?limit=2`, `${ORIGIN}/v1/files?limit=2&page_token=2`,
      ]);
      expect((await getPage(db.storage, slugOf("a")))?.markdown_body).toContain("Notes of a.");
      expect(await cursorOf(db.storage)).toMatchObject({ mode: "changes", token: "c1" });
      expect(w.requests.every((q) => q.method === "GET")).toBe(true);
    } finally { await db.close(); }
  });

  it("reads only what the change feed names, and a deletion event deletes", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const w = world();
      const h = harness(db.storage, w);
      await h.run();
      w.files.set("b", { entry: file("b", "2026-11-20T09:00:00Z"), text: "Notes of b, edited." });
      w.files.set("d", { entry: file("d"), text: "Notes of d." });
      w.changes.set("c1", { changes: [w.files.get("b")!.entry, w.files.get("d")!.entry, { id: "a", removed: true }], next: "c2" });
      w.requests.length = 0;

      const r = await h.run();
      expect(r.status).toBe("success");
      expect(r.counts).toMatchObject({ pages_written: 2, deletions_seen: 1 });
      expect(w.requests.map((q) => new URL(q.url).pathname)).toEqual(["/v1/changes", "/v1/files/b/content", "/v1/files/d/content"]);
      expect((await getPage(db.storage, slugOf("b")))?.markdown_body).toContain("edited");
      expect(h.deleted).toEqual([`${TEMPLATE_ITEM_PREFIX}a`]);
      expect(await cursorOf(db.storage)).toMatchObject({ mode: "changes", token: "c2" });
    } finally { await db.close(); }
  });

  it("deletes nothing after a relisting it could not fully describe, and reconciles after a complete one", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const w = world();
      const h = harness(db.storage, w);
      await h.run();
      // The cursor is gone and `c` was deleted upstream without an event reaching us.
      w.expired.add("c1");
      w.files.delete("c");
      w.latest = "c5";
      w.listingExtra = [{ type: "file", name: "entry without an id" }];

      const doubtful = await h.run();
      expect(doubtful.status).toBe("success");
      expect(h.deleted).toEqual([]);
      expect(await getPage(db.storage, slugOf("c"))).not.toBeNull();
      expect(await cursorOf(db.storage)).toMatchObject({ mode: "changes", token: "c5" });

      // The same relisting, complete this time: what it did not touch is gone.
      w.expired.add("c5");
      w.listingExtra = [];
      w.latest = "c6";
      await h.run();
      expect(h.deleted).toEqual([`${TEMPLATE_ITEM_PREFIX}c`]);
    } finally { await db.close(); }
  });

  it("lists again a day after a relisting it could not fully describe, and reconciles then", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const w = world();
      const h = harness(db.storage, w);
      await h.run();
      w.expired.add("c1");
      w.files.delete("c");
      w.latest = "c5";
      w.listingExtra = [{ type: "file", name: "entry without an id" }];
      await h.run();
      expect(h.deleted).toEqual([]);

      // The provider describes every entry again, but the change cursor is valid: only a new listing can tell `c` is gone.
      w.listingExtra = [];
      w.latest = "c6";
      w.requests.length = 0;
      await h.run();
      expect(w.requests.map((q) => new URL(q.url).pathname)).toEqual(["/v1/changes"]);
      expect(h.deleted).toEqual([]);

      h.clock.advance(DAY);
      await h.run();
      expect(h.deleted).toEqual([`${TEMPLATE_ITEM_PREFIX}c`]);
      expect(await cursorOf(db.storage)).toMatchObject({ mode: "changes", token: "c6" });
    } finally { await db.close(); }
  });

  it("keeps a file a complete relisting left out unless its own id says it is gone", async () => {
    // Value: protects=a file the listing left out keeps its page while it, or the provider, does not say it is gone; fails_when=missing files are deleted unasked or a refusal counts as gone; why_new=the relisting cases above cover only a file that is gone; seam=none
    for (const [answer, held] of [
      [null, null],
      [() => Response.json({ error: { code: "forbidden" } }, { status: 403 }), "mass_delete"],
      [() => new Response("<html>not found</html>", { status: 404 }), "mass_delete"],
    ] as const) {
      const db = await open();
      try {
        await setup(db.storage);
        const w = world();
        const h = harness(db.storage, w);
        await h.run();
        w.expired.add("c1");
        w.latest = "c5";
        w.unlisted.add("c");
        if (answer !== null) w.byId.set("c", answer);
        await h.run();
        expect(h.deleted).toEqual([]);
        expect(await getPage(db.storage, slugOf("c"))).not.toBeNull();
        const row = await db.storage.engine().query<{ held_reason: string | null }>(`SELECT held_reason FROM connector_items WHERE external_id = $1`, [`${TEMPLATE_ITEM_PREFIX}c`]);
        expect(row.rows[0]!.held_reason).toBe(held);
      } finally { await db.close(); }
    }
  });

  it("fails a change page that does not say whether more follow, and keeps the cursor", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const w = world();
      const h = harness(db.storage, w);
      await h.run();
      w.files.set("d", { entry: file("d"), text: "Notes of d." });
      w.changes.set("c1", { changes: [w.files.get("d")!.entry], next: "c2", noHasMore: true });

      const r = await h.run();
      expect(r.status).not.toBe("success");
      expect(await getPage(db.storage, slugOf("d"))).toBeNull();
      expect(await cursorOf(db.storage)).toMatchObject({ mode: "changes", token: "c1" });
    } finally { await db.close(); }
  });

  it("starts over only on the provider's expired-cursor answer, never on another error", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const w = world();
      const h = harness(db.storage, w);
      await h.run();
      w.files.delete("c");
      for (const status of [404, 410, 503]) {
        w.failing.set("c1", status);
        w.requests.length = 0;
        const r = await h.run();
        expect(r.status).not.toBe("success");
        expect(w.requests.some((q) => new URL(q.url).pathname === "/v1/files")).toBe(false);
      }
      expect(h.deleted).toEqual([]);
      expect(await cursorOf(db.storage)).toMatchObject({ mode: "changes", token: "c1" });
    } finally { await db.close(); }
  });

  it("never deletes a file whose read answers 404, and holds the cursor until it is read", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const w = world();
      const h = harness(db.storage, w);
      await h.run();
      w.files.set("b", { entry: file("b", "2026-11-20T09:00:00Z"), text: "Notes of b, edited." });
      w.changes.set("c1", { changes: [w.files.get("b")!.entry], next: "c2" });
      w.unreadable.add("b");

      const failed = await h.run();
      expect(failed.status).toBe("partial");
      expect(failed.counts.items_failed).toBe(1);
      expect(h.deleted).toEqual([]);
      expect((await getPage(db.storage, slugOf("b")))?.markdown_body).toContain("Notes of b.");
      expect(await cursorOf(db.storage)).toMatchObject({ token: "c1" });

      w.unreadable.delete("b");
      const fixed = await h.run();
      expect(fixed.status).toBe("success");
      expect((await getPage(db.storage, slugOf("b")))?.markdown_body).toContain("edited");
      expect(await cursorOf(db.storage)).toMatchObject({ token: "c2" });
    } finally { await db.close(); }
  });

  it("moves the cursor past a settled page only, not past one whose item failed", async () => {
    const db = await open();
    try {
      await setup(db.storage);
      const w = world();
      const h = harness(db.storage, w);
      await h.run();
      w.files.set("d", { entry: file("d"), text: "Notes of d." });
      w.files.set("e", { entry: file("e"), text: "Notes of e." });
      w.changes.set("c1", { changes: [w.files.get("d")!.entry], next: "c2", hasMore: true });
      w.changes.set("c2", { changes: [w.files.get("e")!.entry], next: "c3" });
      w.unreadable.add("e");

      const r = await h.run();
      expect(r.status).toBe("partial");
      expect(await getPage(db.storage, slugOf("d"))).not.toBeNull();
      expect(await getPage(db.storage, slugOf("e"))).toBeNull();
      // The first page committed; the second is read again next run.
      expect(await cursorOf(db.storage)).toMatchObject({ token: "c2" });
    } finally { await db.close(); }
  });
});
