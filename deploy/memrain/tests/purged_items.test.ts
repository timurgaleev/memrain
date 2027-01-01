/**
 * A page somebody purged stays out when its source changes, for every way a
 * page comes in, and comes back once it is allowed again (core/purged-items.ts,
 * http/purged-items.ts).
 * Value: protects=a mail thread, chat, file or conversation deleted for good not returning with its next change;
 * fails_when=only the old text is refused, the item returns at another address or in another part, one person lists or
 * allows another person's item, or Allow again brings nothing back.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storageEngines } from "./helpers/storage-engines.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { deletePage, getPage, putPage } from "../src/core/pages.ts";
import { purgeDeletedPages } from "../src/core/pages-purge.ts";
import { allowAgain, listPurged } from "../src/core/purged-items.ts";
import { registerSource } from "../src/core/sources.ts";
import { runConnectorSync, type SyncAccount, type SyncAdapter, type SyncItem } from "../src/core/connectors/sync-engine.ts";
import { ConnectorClient } from "../src/core/connectors/client.ts";
import { addFolderSource, folderFileRows } from "../src/core/folder-source.ts";
import { syncFolderSource } from "../src/core/folder-sync.ts";
import { ingestSessions } from "../src/core/transcripts/ingest.ts";
import type { TranscriptSession } from "../src/core/transcripts/types.ts";
import type { Storage } from "../src/core/storage.ts";

setDefaultTimeout(60_000);
const ACCOUNT = "6d2f0c1a-3b4e-4f5a-8b6c-7d8e9f0a1b2c";
const embedFn = async (t: string) => deterministicEmbed(t);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`purged items (${name})`, () => {
  let db: { storage: Storage; close: () => Promise<void> };
  beforeEach(async () => { db = await open(); });
  afterEach(async () => { await db.close(); });

  const purge = async (...slugs: string[]) => {
    for (const slug of slugs) await deletePage(db.storage, slug);
    const r = await purgeDeletedPages(db.storage.engine(), 0, undefined, { slugs, tombstone: true });
    expect(r.count).toBe(slugs.length);
  };
  const body = async (slug: string) => (await getPage(db.storage, slug))?.markdown_body ?? null;

  describe("a connected source", () => {
    const account: SyncAccount = { id: ACCOUNT, sourceId: "conn", provider: "test", enabled: true, status: "active", itemCapDaily: 5000, spendCapUsdDaily: 1 };
    const item = (version: string, text: string, slug = "test/acct/a"): SyncItem => ({ externalId: "a", version, slug, type: "note", title: "A", body: text });
    /** One run that lists `items`; `refetch` answers what the engine asks for by id. */
    const run = async (items: SyncItem[], refetch?: SyncItem, maxPartBytes?: number) => {
      const adapter: SyncAdapter = {
        streams: () => ["items"],
        page: async () => ({ ok: true, items, checkpoint: "c", done: true }),
        ...(refetch ? { refetch: async () => ({ kind: "item" as const, item: refetch }) } : {}),
      };
      return runConnectorSync(db.storage, account, {
        adapter, embedFn, env: { MEMRAIN_CONNECTORS_ENABLED: "1" }, holder: "t",
        tokenSource: async () => ({ token: async () => "t", refresh: async () => "t" }),
        client: (_a, tokenSource) => new ConnectorClient({ origin: "https://api.provider.test", tokenSource }),
        accounts: { markNeedsReconnect: async () => {} },
        ...(maxPartBytes ? { maxPartBytes } : {}),
      });
    };
    beforeEach(async () => {
      await registerSource(db.storage.engine(), { id: "conn", kind: "other", pathPrefix: "test/acct/" });
      await db.storage.engine().query(
        `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label) VALUES ($1, 'conn', 'test', 'admin:operator', 'owner@example.test')`, [ACCOUNT]);
    });

    it("stays out when it changes, also at a new address, and comes back once allowed again", async () => {
      await run([item("1", "First text.")]);
      await purge("test/acct/a");
      const changed = await run([item("2", "First text. And an answer.")]);
      expect(changed.status).toBe("success");
      expect(changed.counts).toMatchObject({ pages_written: 0, items_failed: 0, items_held: 0 });
      await run([item("3", "Another answer.", "test/acct/later/a")]);
      expect([await body("test/acct/a"), await body("test/acct/later/a")]).toEqual([null, null]);

      expect((await listPurged(db.storage.engine(), ["conn"])).items.map((i) => i.slug)).toEqual(["test/acct/a"]);
      expect(await allowAgain(db.storage.engine(), "conn", "test/acct/a")).toBe(1);
      // Nothing new is listed: the item is asked for by its id.
      const back = await run([], item("3", "Another answer."));
      expect(back.counts.pages_written).toBe(1);
      expect(await body("test/acct/a")).toBe("Another answer.");
      expect((await listPurged(db.storage.engine(), ["conn"])).items).toEqual([]);
    });

    it("keeps a long document out when it or one part of it was purged", async () => {
      const long = (word: string) => Array.from({ length: 60 }, (_, i) => `${word} paragraph ${i} of a long document.`).join("\n\n");
      await run([item("1", long("old"))], undefined, 1000);
      const slugs = (await db.storage.engine().query<{ slug: string }>(`SELECT slug FROM pages WHERE source_id = 'conn' ORDER BY slug`)).rows.map((r) => r.slug);
      expect(slugs.length).toBeGreaterThan(2);
      await purge("test/acct/a/part-002");
      await run([item("2", long("new"))], undefined, 1000);
      expect(await body("test/acct/a/part-002")).toBeNull();
      expect(await body("test/acct/a/part-001")).toContain("old paragraph");
      expect((await listPurged(db.storage.engine(), ["conn"])).items.map((i) => i.slug)).toEqual(["test/acct/a"]);
    });

    it("still writes a page somebody wrote at the address again", async () => {
      await run([item("1", "First text.")]);
      await purge("test/acct/a");
      await putPage(db.storage, { slug: "test/acct/a", markdown_body: "My own page.", source_id: "conn" });
      await run([item("2", "Second text.")]);
      expect(await body("test/acct/a")).toContain("Second text.");
    });
  });

  it("keeps a purged file out when it changes or moves, without calling it a failure", async () => {
    const root = mkdtempSync(join(tmpdir(), "memrain-purged-"));
    try {
      await addFolderSource(db.storage.engine(), { root, id: "folder-docs" });
      const sync = async () => syncFolderSource(db.storage, "folder-docs", { embedFn });
      writeFileSync(join(root, "plan.md"), "The first plan.");
      await sync();
      const slug = (await folderFileRows(db.storage.engine(), "folder-docs"))[0]!.slug;
      await purge(slug);
      writeFileSync(join(root, "plan.md"), "The plan, changed and longer.");
      const changed = await sync();
      expect(changed).toMatchObject({ created: 0, updated: 0, failed: 0 });
      renameSync(join(root, "plan.md"), join(root, "plan-b.md"));
      await sync();
      writeFileSync(join(root, "plan-b.md"), "The plan, changed once more, after the move.");
      await sync();
      const pages = async () => (await db.storage.engine().query<{ markdown_body: string }>(`SELECT markdown_body FROM pages WHERE source_id = 'folder-docs' AND deleted_at IS NULL`)).rows;
      expect(await pages()).toEqual([]);
      expect(await allowAgain(db.storage.engine(), "folder-docs", slug)).toBe(1);
      await sync();
      expect((await pages()).map((p) => p.markdown_body)).toEqual(["The plan, changed once more, after the move."]);
      await purge(slug);
      rmSync(join(root, "plan-b.md"));
      writeFileSync(join(root, "other.md"), "Another file.");
      expect((await sync()).status).toBe("ok");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps an uploaded conversation out as a whole, and takes it once allowed again", async () => {
    const session = (...texts: string[]): TranscriptSession => ({
      id: "c-1", format: "chatgpt", title: "Trip", startedAt: Date.parse("2026-05-01T10:00:00Z"),
      messages: texts.map((text, i) => ({ id: `m${i}`, role: i % 2 ? "assistant" : "user", speaker: i % 2 ? "ChatGPT" : "You", text, ts: Date.parse("2026-05-01T10:00:00Z") + i * 60_000 })),
    });
    await ingestSessions(db.storage, [session("Where to go?", "To the sea.")], { embedFn });
    const slug = (await db.storage.engine().query<{ slug: string }>(`SELECT slug FROM pages WHERE slug LIKE 'transcripts/%'`)).rows[0]!.slug;
    await purge(slug);
    const again = await ingestSessions(db.storage, [session("Where to go?", "To the sea.", "And then?")], { embedFn });
    expect(again).toMatchObject({ parts_written: 0, sessions_failed: 1 });
    expect(await body(slug)).toBeNull();
    const [listed] = (await listPurged(db.storage.engine(), ["default"])).items;
    expect(listed!.slug).toBe(slug.replace(/-p1$/, ""));
    await allowAgain(db.storage.engine(), "default", listed!.slug);
    expect((await ingestSessions(db.storage, [session("Where to go?", "To the sea.", "And then?")], { embedFn })).parts_written).toBe(1);
  });
});
