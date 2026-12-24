/**
 * What the health counts read. A chunk's text lives out of line (TOAST) once it
 * is long, and a corpus-wide count must not fetch it: the metrics are polled,
 * and reading every chunk's text took minutes on a cold production cache.
 *
 * Value: protects=health counts and the backfill's candidate test never read long chunk text;
 * fails_when=the content test detoasts again or the per-source query evaluates it twice;
 * why_new=source_health.test.ts checks the numbers, not what computing them costs; seam=none
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chunkMarkdown } from "../src/core/chunkers/recursive.ts";
import { codeEmbeddableChunkFragment, embeddableChunkFragment } from "../src/core/embed-skip.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { brainHealthMetrics, collectPerSourceHealth } from "../src/core/source-health.ts";
import { Storage } from "../src/core/storage.ts";

const CHUNKS = 200;
let dir: string;
let storage: Storage;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "memrain-health-cost-"));
  storage = new Storage({ dbPath: join(dir, "db") });
  await storage.init();
  const e = storage.raw();
  await e.query(`INSERT INTO documents (id, source_path, frontmatter) VALUES ('big', 'n/big.md', '{}'::jsonb)`);
  for (let i = 0; i < CHUNKS; i++) {
    await e.query(`INSERT INTO chunks (id, document_id, chunk_index, content) VALUES ($1, 'big', $2, $3)`, [
      `big_c${i}`,
      i,
      randomBytes(6_000).toString("base64"),
    ]);
  }
  await e.exec("VACUUM ANALYZE chunks");
});

afterAll(async () => {
  await storage.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Shared blocks every query of `run` touches, by EXPLAIN on the same statements. */
async function blocksRead(run: (e: Engine) => Promise<unknown>): Promise<number> {
  const real = storage.raw();
  let blocks = 0;
  const counting = new Proxy(real, {
    get(target, key) {
      if (key !== "query") return Reflect.get(target, key, target);
      return async (sql: string, params?: unknown[]) => {
        const plan = await real.query<{ "QUERY PLAN": { Plan: Record<string, number> }[] }>(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,
          params,
        );
        const root = plan.rows[0]!["QUERY PLAN"][0]!.Plan;
        blocks += root["Shared Hit Blocks"]! + root["Shared Read Blocks"]!;
        return real.query(sql, params);
      };
    },
  });
  await run(counting as Engine);
  return blocks;
}

describe("health counts leave long chunk text on disk", () => {
  // Each 8 KB text is at least four TOAST pages, so reading them all once is 800+ blocks.
  it("brain-level metrics", async () => {
    expect(await blocksRead(brainHealthMetrics)).toBeLessThan(CHUNKS * 3);
    expect((await brainHealthMetrics(storage.raw())).embeddable_chunks).toBe(CHUNKS);
  });

  it("per-source metrics", async () => {
    expect(await blocksRead((e) => collectPerSourceHealth(e))).toBeLessThan(CHUNKS * 3);
  });
});

describe("the content half of the embeddable predicate", () => {
  const cases: [string, string, boolean][] = [
    ["empty", "", false],
    ["spaces", "   ", false],
    ["256 spaces", " ".repeat(256), false],
    ["one letter", " a ", true],
    ["a multi-byte letter", "ß", true],
    // Not produced by a chunker (below). It counts on both sides, so the embed
    // refuses it and doctor names the failing chunk instead of nobody seeing it.
    ["257 spaces", " ".repeat(257), true],
    ["long text", "word ".repeat(200), true],
  ];
  for (const [name, content, expected] of cases) {
    it(`${name}: ${expected}`, async () => {
      for (const [kind, fragment] of [["note", embeddableChunkFragment("d", "c")], ["code", codeEmbeddableChunkFragment("d", "c")]] as const) {
        const r = await storage.raw().query<{ ok: boolean }>(
          `SELECT (${fragment}) AS ok
             FROM (SELECT $1::text AS content) c,
                  (SELECT NULL::timestamptz AS deleted_at, false AS archived, jsonb_build_object('kind', $2::text) AS frontmatter) d`,
          [content, kind],
        );
        expect(r.rows[0]?.ok).toBe(expected);
      }
    });
  }

  it("no chunk of nothing but blanks comes out of the chunker", () => {
    const text = `# Title\n\n${" ".repeat(5_000)}\n\n${"\n".repeat(500)}\n\nEnd.${" ".repeat(9_000)}`;
    for (const c of chunkMarkdown(text).chunks) expect(c.trim().length).toBeGreaterThan(0);
    for (const c of chunkMarkdown(" ".repeat(20_000)).chunks) expect(c.trim().length).toBeGreaterThan(0);
  });
});
