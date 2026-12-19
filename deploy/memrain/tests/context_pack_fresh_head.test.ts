/**
 * context_pack fresh head (MEMRAIN_CONTEXT_FRESH_HEAD=1): the first quarter
 * of the brain-fact slots go to the newest facts, ahead of the confidence
 * order, so what just happened is not crowded out by old confident facts.
 * Off by default: the pack is the confidence order as before.
 *
 * Value: protects=a session-start pack shows the newest facts when the operator opts in, and nothing changes when
 * they do not; fails_when=the head is ignored, takes more than its quarter, duplicates a tail fact, or the default
 * pack changes
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { addFact } from "../src/core/facts.ts";
import { buildContextPack, freshHeadEnabled } from "../src/core/context/context-pack.ts";

setDefaultTimeout(60000);

describe("context_pack fresh head", () => {
  let dir: string;
  let storage: Storage;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "memrain-fresh-head-"));
    storage = new Storage({ dbPath: join(dir, "db") });
    await storage.init();
    for (let i = 0; i < 8; i++) {
      await addFact(storage, { entity_slug: `projects/old${i}`, fact: `OLD_${i} settled long ago`, confidence: 0.95 });
    }
    await storage.engine().exec(`UPDATE entity_facts SET written_at = now() - interval '30 days'`);
    await addFact(storage, { entity_slug: "projects/new", fact: "FRESH_A noted yesterday", confidence: 0.4 });
    await storage.engine().exec(`UPDATE entity_facts SET written_at = now() - interval '1 day' WHERE fact LIKE 'FRESH_A%'`);
    await addFact(storage, { entity_slug: "projects/new", fact: "FRESH_B noted just now", confidence: 0.3 });
  });
  afterAll(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });
  afterEach(() => {
    delete process.env.MEMRAIN_CONTEXT_FRESH_HEAD;
  });

  const texts = async (factsLimit: number) =>
    (await buildContextPack(storage, { factsLimit, tokenBudget: 8000, decay: false })).facts.map((f) => f.fact ?? "");

  it("is off by default: the confidence order leaves the new low-confidence facts out", async () => {
    expect(freshHeadEnabled(undefined)).toBe(false);
    expect(freshHeadEnabled("1")).toBe(true);
    const facts = await texts(4);
    expect(facts.length).toBe(4);
    expect(facts.every((f) => f.startsWith("OLD_"))).toBe(true);
  });

  it("with the setting on, the newest facts take the first quarter of the slots, newest first", async () => {
    process.env.MEMRAIN_CONTEXT_FRESH_HEAD = "1";
    const four = await texts(4);
    expect(four.length).toBe(4);
    expect(four[0]).toStartWith("FRESH_B");
    expect(four.slice(1).every((f) => f.startsWith("OLD_"))).toBe(true);
    const eight = await texts(8);
    expect(eight.slice(0, 2).map((f) => f.slice(0, 7))).toEqual(["FRESH_B", "FRESH_A"]);
    expect(new Set(eight).size).toBe(8);
  });
});
