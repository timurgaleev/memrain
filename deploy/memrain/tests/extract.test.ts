/**
 * Extract tests — seed chunks with embedded markdown, then re-extract
 * entities. Deletes stale mentions, inserts fresh ones from the extractor.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { extractAll } from "../src/core/extract.ts";
import { findBacklinks } from "../src/core/backlinks.ts";
import { countSharedEntityRows, entityId, extractEntities, TEXT_ENTITY_TYPES } from "../src/core/entities.ts";
import { codeDefs, codeIndexReadiness } from "../src/core/code-graph.ts";

let tmp: string;
let storage: Storage;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-extract-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});

afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("extractAll", () => {
  it("populates entity_mentions for chunks that lacked them", async () => {
    const db = storage.raw();
    await db.exec(`
      INSERT INTO documents (id, source_path, title, frontmatter) VALUES
        ('d1', '/vault/a.md', 'A', '{"tags":["foo"]}'::jsonb);
      INSERT INTO chunks (id, document_id, chunk_index, content) VALUES
        ('d1c0', 'd1', 0, 'See [[Bar]] and #baz on 2026-01-01'),
        ('d1c1', 'd1', 1, 'plain text, no markup');
    `);
    const r = await extractAll(storage);
    expect(r.documents).toBe(1);
    expect(r.chunks).toBe(2);
    expect(r.mentionsBefore).toBe(0);
    expect(r.mentionsAfter).toBeGreaterThan(0);
    expect(r.errors).toEqual([]);

    // chunk 0: wikilink Bar + tag baz + tag foo (frontmatter) + date 2026-01-01 = 4
    const c0 = await db.query<{ c: number }>(
      "SELECT COUNT(*)::int AS c FROM entity_mentions WHERE chunk_id='d1c0'",
    );
    expect(c0.rows[0]!.c).toBe(4);

    // chunk 1: nothing extractable
    const c1 = await db.query<{ c: number }>(
      "SELECT COUNT(*)::int AS c FROM entity_mentions WHERE chunk_id='d1c1'",
    );
    expect(c1.rows[0]!.c).toBe(0);
  });

  it("replaces stale entity_mentions instead of accumulating", async () => {
    const db = storage.raw();
    await db.exec(`
      INSERT INTO documents (id, source_path, title) VALUES
        ('d1', '/vault/a.md', 'A');
      INSERT INTO chunks (id, document_id, chunk_index, content) VALUES
        ('d1c0', 'd1', 0, 'now points to [[New]]');
      INSERT INTO entities (id, type, name) VALUES
        ('wikilink:old', 'wikilink', 'Old');
      INSERT INTO entity_mentions (chunk_id, entity_id, surface_form)
        VALUES ('d1c0', 'wikilink:old', 'Old');
    `);
    const before = await db.query<{ c: number }>(
      "SELECT COUNT(*)::int AS c FROM entity_mentions WHERE chunk_id='d1c0'",
    );
    expect(before.rows[0]!.c).toBe(1);

    await extractAll(storage);

    const after = await db.query<{ name: string }>(
      `SELECT e.name FROM entity_mentions em
       JOIN entities e ON e.id = em.entity_id
       WHERE em.chunk_id='d1c0'`,
    );
    expect(after.rows.map((r) => r.name)).toEqual(["New"]);
  });

  it("keeps code-* mentions on a code chunk while replacing its text mentions", async () => {
    const db = storage.raw();
    await db.exec(`
      INSERT INTO documents (id, source_path, title, frontmatter) VALUES
        ('d1', '/repo/src/core/cycle/index.ts', 'index.ts', '{"kind":"code"}'::jsonb);
      INSERT INTO chunks (id, document_id, chunk_index, content) VALUES
        ('d1c0', 'd1', 0, 'export async function runCycleOnce() { /* see #cycle on 2026-09-01 */ }');
    `);
    const seeded = [
      { type: "code-def", name: "runCycleOnce" },
      { type: "code-ref", name: "Storage" },
      { type: "wikilink", name: "Stale" },
    ] as const;
    for (const e of seeded) {
      const eid = entityId(e.type, e.name);
      await db.query("INSERT INTO entities (id, type, name) VALUES ($1, $2, $3)", [eid, e.type, e.name]);
      await db.query(
        "INSERT INTO entity_mentions (chunk_id, entity_id, surface_form) VALUES ('d1c0', $1, $2)",
        [eid, e.name],
      );
    }

    const r = await extractAll(storage, { all: true });
    expect(r.errors).toEqual([]);

    const rows = await db.query<{ type: string; name: string }>(
      `SELECT e.type, e.name FROM entity_mentions em
         JOIN entities e ON e.id = em.entity_id
        WHERE em.chunk_id = 'd1c0' ORDER BY e.type, e.name`,
    );
    const got = rows.rows.map((x) => `${x.type}:${x.name}`);
    expect(got).toContain("code-def:runCycleOnce");
    expect(got).toContain("code-ref:Storage");
    expect(got).not.toContain("wikilink:Stale");
    expect(got).toContain("tag:cycle");
    expect(got).toContain("date:2026-09-01");

    const engine = storage.engine();
    const def = await codeDefs(engine, "runCycleOnce");
    expect(def.count).toBe(1);
    expect(def.mentions[0]!.source_path).toBe("/repo/src/core/cycle/index.ts");
    expect((await codeIndexReadiness(engine)).state).toBe("ready");
  });

  it("every type extractEntities emits is one the re-extract replaces", () => {
    const ents = extractEntities(
      "See [[Alpha]], [[Beta|b]], #tag-one #nested/tag on 2026-01-02 and 2025-12-31",
      { tags: ["fm-tag"] },
    );
    const types = new Set(ents.map((e) => e.type));
    expect(types.size).toBeGreaterThan(0);
    for (const t of types) expect(TEXT_ENTITY_TYPES).toContain(t);
  });

  it("respects maxDocs cap", async () => {
    const db = storage.raw();
    await db.exec(`
      INSERT INTO documents (id, source_path, title) VALUES
        ('d1', '/a.md', 'A'),
        ('d2', '/b.md', 'B'),
        ('d3', '/c.md', 'C');
      INSERT INTO chunks (id, document_id, chunk_index, content) VALUES
        ('d1c0', 'd1', 0, 'mentions [[X]]'),
        ('d2c0', 'd2', 0, 'mentions [[Y]]'),
        ('d3c0', 'd3', 0, 'mentions [[Z]]');
    `);
    const r = await extractAll(storage, { maxDocs: 2 });
    expect(r.documents).toBe(2);
    expect(r.chunks).toBe(2);
  });

  it("handles documents with zero chunks", async () => {
    const db = storage.raw();
    await db.exec(`
      INSERT INTO documents (id, source_path, title) VALUES
        ('d1', '/empty.md', 'Empty');
    `);
    const r = await extractAll(storage);
    expect(r.documents).toBe(0); // doc with no chunks is skipped before increment
    expect(r.chunks).toBe(0);
    expect(r.errors).toEqual([]);
  });
});

describe("names with letters outside a-z", () => {
  const ANNA = "\u0410\u043D\u043D\u0430";
  const OLEG = "\u041E\u043B\u0435\u0433";

  it("two names get two rows, and a row stored before keeps its id", async () => {
    const db = storage.raw();
    // Both names shared one row; Anna's name was stored first.
    await db.exec(`
      INSERT INTO documents (id, source_path, title) VALUES ('d1', '/vault/a.md', 'A'), ('d2', '/vault/b.md', 'B'), ('d3', '/vault/c.md', 'C');
      INSERT INTO chunks (id, document_id, chunk_index, content) VALUES
        ('d1c0', 'd1', 0, 'met [[${ANNA}]]'), ('d2c0', 'd2', 0, 'met [[${OLEG}|him]]'), ('d3c0', 'd3', 0, 'met [[${OLEG}]]');
      INSERT INTO entities (id, type, name) VALUES ('ent_wikilink_x', 'wikilink', '${ANNA}');
      INSERT INTO entity_mentions (chunk_id, entity_id, surface_form) VALUES
        ('d1c0', 'ent_wikilink_x', '[[${ANNA}]]'), ('d2c0', 'ent_wikilink_x', '[[${OLEG}|him]]');`);
    expect(await countSharedEntityRows(db)).toBe(1);
    // Read before anything is indexed again: the shared row answers each name with its own pages.
    expect((await findBacklinks(storage, ANNA)).map((h) => h.documentId)).toEqual(["d1"]);

    expect((await extractAll(storage)).errors).toEqual([]);
    const rows = await db.query<{ id: string; name: string }>("SELECT id, name FROM entities ORDER BY id");
    expect(rows.rows).toEqual([
      { id: "ent_wikilink_x", name: ANNA },
      { id: entityId("wikilink", OLEG), name: OLEG },
    ]);
    expect(await countSharedEntityRows(db)).toBe(0);
    expect((await findBacklinks(storage, ANNA)).map((h) => h.documentId)).toEqual(["d1"]);
    expect((await findBacklinks(storage, OLEG)).map((h) => h.documentId).sort()).toEqual(["d2", "d3"]);
  });
});
