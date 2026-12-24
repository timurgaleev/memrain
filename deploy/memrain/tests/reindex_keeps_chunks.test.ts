/**
 * A re-index leaves the chunks it does not change in place.
 *
 * Value: protects=an append rewrites only the tail of a page, not every chunk,
 * vector and HNSW entry of it, while the end state equals a full rewrite;
 * fails_when=the index transaction deletes and re-inserts every chunk again, or
 * keeps a chunk whose metadata, entities or vector input changed;
 * why_new=the reuse tests count embed calls, not the rows written; seam=none;
 * no_claim=runs on PGLite, the write volume on Postgres is measured separately.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { indexDocument } from "../src/core/indexer.ts";
import { writeDocumentTransaction, type ChunkWrite } from "../src/core/indexer-tx.ts";
import { deterministicEmbed } from "./det-embed.ts";

let tmp: string;
let storage: Storage;
const embedFn = async (t: string) => deterministicEmbed(t);

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-keep-chunks-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});
afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

interface Row { id: string; chunk_at: string; vector_at: string | null; content: string; vec: string | null; input_hash: string | null }
/** `*_at` is the physical row version: it changes when the row is rewritten. */
const rows = async (): Promise<Row[]> =>
  (await storage.engine().query<Row>(
    `SELECT c.id, c.xmin::text || c.ctid::text AS chunk_at, e.xmin::text || e.ctid::text AS vector_at,
            c.content, e.vector::text AS vec, e.input_hash
       FROM chunks c LEFT JOIN embeddings e ON e.chunk_id = c.id ORDER BY c.chunk_index`)).rows;
const mentions = async (): Promise<string[]> =>
  (await storage.engine().query<{ m: string }>(
    `SELECT m.chunk_id || ' ' || e.type || ':' || e.name AS m
       FROM entity_mentions m JOIN entities e ON e.id = m.entity_id ORDER BY 1`)).rows.map((r) => r.m);

const section = (n: number) =>
  `## Part ${n}\n\n` + Array.from({ length: 60 }, (_, i) => `Sentence ${i} of part ${n} names [[topic-${n}]] once more.`).join(" ");
const page = (parts: number, tail = "") => `# Log\n\n${Array.from({ length: parts }, (_, i) => section(i + 1)).join("\n\n")}${tail}`;
const index = (text: string) => indexDocument(storage, { sourcePath: "/notes/log.md", text }, { embedFn });

describe("re-index of a page", () => {
  it("keeps the ids, rows and vectors of the chunks an append does not touch", async () => {
    await index(page(6));
    const before = await rows();
    expect(before.length).toBeGreaterThan(4);
    const result = await index(page(7));
    const after = await rows();
    const untouched = before.filter((b, i) => after[i]?.content === b.content);
    expect(untouched.length).toBeGreaterThanOrEqual(before.length - 1);
    expect(after.slice(0, untouched.length)).toEqual(untouched);
    expect(after.length).toBeGreaterThan(before.length);
    expect(result).toMatchObject({ chunks: after.length, embeddings: after.length });
  });

  it("ends in the same state as indexing the text for the first time", async () => {
    await index(page(6));
    await index(page(4, "\n\n## End\n\nA new ending about [[another-topic]]."));
    const edited = { rows: (await rows()).map(({ chunk_at: _c, vector_at: _v, ...r }) => r), mentions: await mentions() };
    await storage.engine().query("DELETE FROM documents");
    await index(page(4, "\n\n## End\n\nA new ending about [[another-topic]]."));
    expect(edited).toEqual({ rows: (await rows()).map(({ chunk_at: _c, vector_at: _v, ...r }) => r), mentions: await mentions() });
  });
});

describe("a stored chunk with the same text", () => {
  const write = (chunk: Partial<ChunkWrite>, model = "det") =>
    writeDocumentTransaction(
      storage,
      { documentId: "doc_k", sourcePath: "/notes/k.md", title: "k", frontmatter: {}, embeddingModel: model },
      [{ text: "same text", entities: [], embedding: deterministicEmbed("same text"), embeddingInputHash: "h1", ...chunk }],
    );
  const at = async () => (await rows())[0]!.chunk_at;

  it("is kept when nothing else differs", async () => {
    await write({});
    const first = await at();
    await write({});
    expect(await at()).toBe(first);
  });

  const changes: Array<[string, Partial<ChunkWrite>, string?]> = [
    ["vector input", { embeddingInputHash: "h2" }],
    ["vector without a known input", { embeddingInputHash: null }],
    ["no vector", { embedding: null, embeddingInputHash: null }],
    ["embedding model", {}, "other"],
    ["line range", { startLine: 3, endLine: 9 }],
    ["contextual tier", { contextualTier: "deterministic" }],
    ["entities", { entities: [{ type: "tag", name: "new", surfaceForm: "#new" }] }],
  ];
  for (const [what, chunk, model] of changes) {
    it(`is rewritten when its ${what} differs`, async () => {
      await write({});
      const first = await at();
      await write(chunk, model);
      expect(await at()).not.toBe(first);
      if (chunk.embedding === null) expect((await rows())[0]!.vec).toBeNull();
      if (chunk.entities) expect(await mentions()).toEqual(["doc_k_c0 tag:new"]);
    });
  }

  it("is rewritten after failed embeds, so a re-index gives it a new chance", async () => {
    await write({ embedding: null, embeddingInputHash: null });
    await storage.engine().query("UPDATE chunks SET embed_failures = 5");
    await write({ embedding: null, embeddingInputHash: null });
    const r = await storage.engine().query<{ n: number }>("SELECT embed_failures AS n FROM chunks");
    expect(r.rows[0]!.n).toBe(0);
  });
});
