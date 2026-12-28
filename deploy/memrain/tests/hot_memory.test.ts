/**
 * hot_memory tests (Phase A.5) -- schema + thin CRUD wrapper.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import {
  listHotFacts,
  listRecentHotFacts,
  supersedeHotFact,
} from "../src/core/hot_memory.ts";

let tmp: string;
let storage: Storage;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-hot-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});

afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

/** A stored row, written straight to the table: nothing in the code writes it any more. */
async function recordHotFact(
  s: Storage,
  row: { entity_slug: string; fact: string; effective_confidence?: number; session_id?: string },
): Promise<{ id: number }> {
  const r = await s.engine().query<{ id: number }>(
    `INSERT INTO hot_memory (entity_slug, fact, effective_confidence, session_id) VALUES ($1, $2, $3, $4) RETURNING id`,
    [row.entity_slug, row.fact, row.effective_confidence ?? 1, row.session_id ?? null],
  );
  return r.rows[0]!;
}

describe("supersedeHotFact", () => {
  it("marks old row as superseded by new", async () => {
    const a = await recordHotFact(storage, {
      entity_slug: "people/alice",
      fact: "works at Acme",
    });
    const b = await recordHotFact(storage, {
      entity_slug: "people/alice",
      fact: "works at Globex",
    });
    const r = await supersedeHotFact(storage, a.id, b.id);
    expect(r.updated).toBe(true);
    expect(r.superseded_by).toBe(b.id);
    const live = await listHotFacts(storage, "people/alice");
    expect(live.length).toBe(1);
    expect(live[0]!.fact).toBe("works at Globex");
  });

  it("re-superseding with the same new id is idempotent", async () => {
    const a = await recordHotFact(storage, {
      entity_slug: "x",
      fact: "a",
    });
    const b = await recordHotFact(storage, {
      entity_slug: "x",
      fact: "b",
    });
    await supersedeHotFact(storage, a.id, b.id);
    const r = await supersedeHotFact(storage, a.id, b.id);
    expect(r.updated).toBe(true);
    expect(r.superseded_by).toBe(b.id);
  });

  it("losing concurrent supersede reveals the winner via superseded_by", async () => {
    const a = await recordHotFact(storage, { entity_slug: "x", fact: "a" });
    const b = await recordHotFact(storage, { entity_slug: "x", fact: "b" });
    const c = await recordHotFact(storage, { entity_slug: "x", fact: "c" });
    const won = await supersedeHotFact(storage, a.id, b.id);
    expect(won.updated).toBe(true);
    const lost = await supersedeHotFact(storage, a.id, c.id);
    expect(lost.updated).toBe(false);
    expect(lost.superseded_by).toBe(b.id);
  });

  it("rejects self-supersede", async () => {
    const a = await recordHotFact(storage, {
      entity_slug: "x",
      fact: "y",
    });
    await expect(supersedeHotFact(storage, a.id, a.id)).rejects.toThrow(
      /itself/,
    );
  });
});

describe("listHotFacts", () => {
  it("unsuperseded_only filters out replaced rows by default", async () => {
    const a = await recordHotFact(storage, { entity_slug: "x", fact: "a" });
    const b = await recordHotFact(storage, { entity_slug: "x", fact: "b" });
    await supersedeHotFact(storage, a.id, b.id);
    const r = await listHotFacts(storage, "x");
    expect(r.length).toBe(1);
    expect(r[0]!.id).toBe(b.id);
  });

  it("unsuperseded_only=false returns the full chain", async () => {
    const a = await recordHotFact(storage, { entity_slug: "x", fact: "a" });
    const b = await recordHotFact(storage, { entity_slug: "x", fact: "b" });
    await supersedeHotFact(storage, a.id, b.id);
    const r = await listHotFacts(storage, "x", { unsuperseded_only: false });
    expect(r.length).toBe(2);
  });

  it("filters by session_id", async () => {
    await recordHotFact(storage, {
      entity_slug: "x",
      fact: "a",
      session_id: "s1",
    });
    await recordHotFact(storage, {
      entity_slug: "x",
      fact: "b",
      session_id: "s2",
    });
    const r = await listHotFacts(storage, "x", { session_id: "s1" });
    expect(r.length).toBe(1);
    expect(r[0]!.fact).toBe("a");
  });

  it("orders by confidence DESC", async () => {
    await recordHotFact(storage, {
      entity_slug: "x",
      fact: "low",
      effective_confidence: 0.3,
    });
    await recordHotFact(storage, {
      entity_slug: "x",
      fact: "high",
      effective_confidence: 0.95,
    });
    const r = await listHotFacts(storage, "x");
    expect(r[0]!.fact).toBe("high");
  });
});

describe("rows written at the same moment", () => {
  it("list newest id first, so a cut list is the same on every read", async () => {
    for (let i = 0; i < 6; i++) await recordHotFact(storage, { entity_slug: "people/tie", fact: `fact ${i}`, effective_confidence: 0.5 });
    await storage.engine().query("UPDATE hot_memory SET written_at = '2026-01-01T00:00:00Z'");
    const ids = [6, 5, 4];
    expect((await listHotFacts(storage, "people/tie", { limit: 3 })).map((r) => Number(r.id))).toEqual(ids);
    expect((await listRecentHotFacts(storage, { limit: 3 })).map((r) => Number(r.id))).toEqual(ids);
  });
});
