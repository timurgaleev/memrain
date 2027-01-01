/**
 * Live-model generation clock (documents) — migration 025.
 *
 * Fresh PGLite Storage per test. Verifies the singleton starts at 0, the
 * raw bump advances it, and a real document write through
 * writeDocumentTransaction bumps it exactly once.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import {
  bumpDocumentClock,
  currentDocumentClock,
} from "../src/core/generation.ts";
import { writeDocumentTransaction } from "../src/core/indexer-tx.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

let tmp: string;
let storage: Storage;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-docclock-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});

afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("document generation clock", () => {
  it("starts at 0 with a singleton row", async () => {
    expect(await currentDocumentClock(storage.engine())).toBe(0);
  });

  it("advances on a raw bump inside a transaction", async () => {
    await storage.engine().transaction(async (tx) => {
      await bumpDocumentClock(tx);
      await bumpDocumentClock(tx);
    });
    expect(await currentDocumentClock(storage.engine())).toBe(2);
  });

  it("bumps once per document write through the indexer", async () => {
    await writeDocumentTransaction(
      storage,
      {
        documentId: "doc_a",
        sourcePath: "/notes/a.md",
        title: "A",
        frontmatter: {},
      },
      [{ text: "hello world", entities: [] }],
    );
    expect(await currentDocumentClock(storage.engine())).toBe(1);

    // Re-indexing the same document (content change) bumps again.
    await writeDocumentTransaction(
      storage,
      {
        documentId: "doc_a",
        sourcePath: "/notes/a.md",
        title: "A",
        frontmatter: {},
      },
      [{ text: "hello world v2", entities: [] }],
    );
    expect(await currentDocumentClock(storage.engine())).toBe(2);
  });
});

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) {
  describe(`document writes side by side (${engine.name})`, () => {
    let db: Awaited<ReturnType<typeof engine.open>>;
    beforeAll(async () => { db = await engine.open(); });
    afterAll(async () => { await db.close(); });

    const names = ["alpha", "beta", "gamma", "delta"];
    const mentions = (order: string[]) =>
      order.map((name) => ({ type: "wikilink" as const, name, surfaceForm: `[[${name}]]` }));
    const write = (id: string, entities: ReturnType<typeof mentions>, afterWrite?: () => Promise<void>) =>
      writeDocumentTransaction(
        db.storage,
        { documentId: id, sourcePath: `/notes/${id}.md`, title: id, frontmatter: {}, ...(afterWrite ? { afterWrite } : {}) },
        [
          { text: `${id} one`, entities, embedding: null, docComment: null, parentSymbolPath: ["Outer", "inner"] },
          { text: `${id} two`, entities: [...entities, ...entities.slice(0, 1)], parentSymbolPath: [] },
        ],
      );

    it("stores every chunk and each name once per chunk", async () => {
      const r = await write("doc_rows", mentions(names));
      expect([r.chunks, r.entities]).toEqual([2, 9]);
      const rows = await db.storage.engine().query<{ id: string; content: string; path: string[] | null; n: number }>(
        `SELECT c.id, c.content, c.parent_symbol_path AS path,
                (SELECT count(*)::int FROM entity_mentions m WHERE m.chunk_id = c.id) AS n
           FROM chunks c WHERE c.document_id = 'doc_rows' ORDER BY c.chunk_index`,
      );
      expect(rows.rows).toEqual([
        { id: "doc_rows_c0", content: "doc_rows one", path: ["Outer", "inner"], n: 4 },
        { id: "doc_rows_c1", content: "doc_rows two", path: null, n: 4 },
      ]);
    });

    // PGLite has one connection, so two open transactions exist only on Postgres.
    it.skipIf(engine.name === "PGLite")("a long write does not hold up another one", async () => {
      await write("doc_seed", mentions(names));
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      let opened = () => {};
      const open = new Promise<void>((resolve) => { opened = resolve; });
      const long = write("doc_long", mentions(names), async () => { opened(); await held; });
      await open;
      const quick = write("doc_quick", mentions([...names].reverse()));
      const first = await Promise.race([quick.then(() => "quick"), Bun.sleep(3000).then(() => "waited")]);
      release();
      await Promise.all([long, quick]);
      expect(first).toBe("quick");
    });
  });
}
