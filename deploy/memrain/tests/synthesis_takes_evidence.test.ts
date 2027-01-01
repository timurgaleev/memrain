/**
 * G29 takes-pipeline fixes — hermetic (no Bedrock).
 *   - propose idempotency includes prompt_version (a bump re-scans docs)
 *   - existing takes are fed back to the extractor as already-captured
 *   - grade evidence: hybrid search scoped to the take's tenant AND to pages
 *     newer than the take (evidenceFn receives the take's since date)
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import {
  proposeTakesPhase,
  gradeTakesPhase,
  hybridEvidence,
} from "../src/core/synthesis/takes.ts";
import type { LlmFn } from "../src/core/llm/haiku.ts";
import { runInWallet } from "../src/core/budget.ts";

let tmp: string;
let storage: Storage;
let engine: Engine;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-takes-ev-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  engine = storage.engine();
});

afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

/** `dated` is the day the text is from; without it only the day of its last change is known. */
async function seedDoc(id: string, body: string, updatedAt?: string, dated?: string): Promise<void> {
  await engine.query(
    `INSERT INTO documents (id, source_path, title) VALUES ($1, $2, $3)`,
    [id, `/vault/${id}.md`, id],
  );
  if (dated) await engine.query(`UPDATE documents SET effective_date = $2::timestamptz WHERE id = $1`, [id, dated]);
  if (updatedAt) {
    await engine.query(`UPDATE documents SET updated_at = $2::timestamptz WHERE id = $1`, [
      id,
      updatedAt,
    ]);
  }
  await engine.query(
    `INSERT INTO chunks (id, document_id, chunk_index, content) VALUES ($1, $2, 0, $3)`,
    [`${id}c0`, id, body],
  );
}

async function seedTake(key: string, set: Record<string, unknown> = {}): Promise<number> {
  await engine.query("INSERT INTO documents (id,source_path,source_id) VALUES ('d1','/vault/d1.md','default') ON CONFLICT (id) DO NOTHING");
  const row = { take_key: key, source_ref: "d1", source_hash: "h", prompt_version: "v", claim_text: `claim ${key}`, kind: "prediction", weight: 0.7, status: "queued", model_id: "m", generated_at: "2024-03-15T12:00:00Z", ...set };
  const cols = Object.keys(row);
  const { rows } = await engine.query<{ id: number }>(
    `INSERT INTO synth_takes (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`, Object.values(row));
  return Number(rows[0]!.id);
}

const fakeLlm = (text: string): LlmFn => async () => ({ text, modelId: "fake-nova" });

describe("propose idempotency includes prompt_version", () => {
  it("re-scans a doc when the prompt version bumps, skips under the same one", async () => {
    await seedDoc("d1", "Y".repeat(500));
    const llm = fakeLlm(`[{"claim_text":"stable claim","kind":"judgment","weight":0.5}]`);
    await proposeTakesPhase(engine, { llmFn: llm, promptVersion: "v1" });
    const same = await proposeTakesPhase(engine, { llmFn: llm, promptVersion: "v1" });
    expect(same.documentsScanned).toBe(0);
    // A prompt bump re-scans the same (doc, hash).
    const bumped = await proposeTakesPhase(engine, { llmFn: llm, promptVersion: "v2" });
    expect(bumped.documentsScanned).toBe(1);
    const { rows } = await engine.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM synth_takes`,
    );
    expect(Number(rows[0]?.n)).toBe(2); // one row per prompt version
  });
});

describe("propose feeds existing takes back for dedup", () => {
  it("injects already-captured claims into the extractor prompt", async () => {
    await seedDoc("d1", "Z".repeat(500));
    await proposeTakesPhase(engine, {
      llmFn: fakeLlm(`[{"claim_text":"first claim","kind":"judgment","weight":0.5}]`),
      promptVersion: "v1",
    });
    const prompts: string[] = [];
    const capture: LlmFn = async (input) => {
      prompts.push(input.user);
      return { text: "[]", modelId: "fake-nova" };
    };
    await proposeTakesPhase(engine, { llmFn: capture, promptVersion: "v2" });
    expect(prompts.length).toBe(1);
    expect(prompts[0]).toContain("ALREADY CAPTURED");
    expect(prompts[0]).toContain("first claim");
  });
});

describe("grade evidence window + tenancy", () => {
  it("passes the take's generated_at date to the evidence retriever", async () => {
    await engine.query("INSERT INTO documents (id,source_path,source_id) VALUES ('d1','/vault/d1.md','default')");
    await engine.query(
      `INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, model_id, generated_at)
       VALUES ('tk1', 'd1', 'h', 'vX', 'old claim', 'm', '2024-03-15T12:00:00Z')`,
    );
    const seen: Array<{ sourceId?: string; since?: string }> = [];
    const r = await gradeTakesPhase(engine, {
      llmFn: fakeLlm(`{"verdict":"unresolvable","confidence":0.1,"reasoning":"x"}`),
      minAgeDays: 0,
      evidenceFn: async (_claim, sourceId, since) => {
        seen.push({
          ...(sourceId !== undefined ? { sourceId } : {}),
          ...(since !== undefined ? { since } : {}),
        });
        return "no evidence";
      },
    });
    expect(r.takesScanned).toBe(1);
    expect(seen[0]?.since).toBe("2024-03-15");
  });
});

describe("hybridEvidence", () => {
  it("marks what is dated before the claim and puts it last", async () => {
    // Old doc (2020) and new doc (2025) with keyword-matching content.
    await seedDoc("old-doc", "the metric target was missed badly in the old world", "2020-01-01T00:00:00Z");
    await seedDoc("new-doc", "the metric target was finally hit this quarter", undefined, "2025-02-01");
    const embedQuery = async () => Array.from<number>({ length: 1024 }).fill(0.01);

    const all = await hybridEvidence(storage, "metric target", { embedQuery });
    expect(all).toContain("new-doc");
    expect(all).toContain("old-doc");

    const recent = await hybridEvidence(storage, "metric target", {
      embedQuery,
      since: "2024-01-01",
    });
    // Older text still says what the claim is about; it is marked so that it does not pass for an outcome.
    expect(recent).toMatch(/new-doc\S* • \d{4}-\d\d-\d\d\] \(dated after the claim\)/);
    expect(recent).toMatch(/old-doc\S* • last changed 2020-01-01\] \(dated BEFORE the claim/);
    expect(recent.indexOf("new-doc")).toBeLessThan(recent.indexOf("old-doc"));
  });

  it("calls a text later than the claim only when that is sure", async () => {
    await seedDoc("same-month", "the metric target was hit, says one", undefined, "2024-03-01");
    await seedDoc("next-month", "the metric target was hit, says two", undefined, "2024-04-01");
    await seedDoc("no-date", "the metric target was hit, says three");
    const embedQuery = async () => Array.from<number>({ length: 1024 }).fill(0.01);
    const marks = async (since: string) => Object.fromEntries([...(await hybridEvidence(storage, "metric target", { embedQuery, since })).matchAll(/vault\/(\S+)\.md[^\]]*\] \((\w+ \w+ \w+)/g)].map((m) => [m[1], m[2]]));
    expect(await marks("2024-03")).toEqual({ "next-month": "dated after the", "same-month": "may be older", "no-date": "may be older" });
    expect(await marks("2024-04-01")).toEqual({ "same-month": "dated BEFORE the", "next-month": "may be older", "no-date": "may be older" });
  });

  it("leaves out both copies of the page a claim was found in", async () => {
    for (const path of ["page://notes/a", "page-truth://notes/a", "page-truth://notes/b"]) {
      await seedDoc(path, `the metric target will be hit, says ${path}`);
      await engine.query("UPDATE documents SET source_path = id, source_id = 'default' WHERE id = $1", [path]);
    }
    await seedTake("t", { source_ref: "page://notes/a", claim_text: "metric target" });
    let sent = "";
    const r = await gradeTakesPhase(engine, { evidenceEmbedQuery: async () => Array.from<number>({ length: 1024 }).fill(0.01), llmFn: async (i) => { sent = i.user; return { text: '{"verdict":"unresolvable","confidence":0.1,"reasoning":"r"}', modelId: "fake" }; } });
    expect(r.takesScanned).toBe(1);
    expect(sent).toContain("page-truth://notes/b");
    expect(sent).not.toContain("://notes/a");
  });

  it("pays for nothing but the vector of the question when the price of a run was named", async () => {
    await seedDoc("new-doc", "what will happen to the metric target in the north region next year is a long story");
    process.env.MEMRAIN_RERANK = "1";
    try {
      const out = await runInWallet({ role: "test", runCapUsd: 0 }, () => hybridEvidence(storage, "what will happen to the metric target in the north region next year", { plain: true, embedQuery: async () => Array.from<number>({ length: 1024 }).fill(0.01) }));
      expect(out).toContain("new-doc");
    } finally {
      delete process.env.MEMRAIN_RERANK;
    }
  });

  it("leaves out the document the claim came from, and the page it stands on", async () => {
    await seedDoc("own-doc", "the metric target will be hit, says this very note");
    await seedDoc("other-doc", "the metric target was finally hit this quarter");
    await engine.query(`INSERT INTO documents (id, source_path, title) VALUES ('own-page', 'page-truth://notes/own', 'own')`);
    await engine.query(`INSERT INTO chunks (id, document_id, chunk_index, content) VALUES ('opc0', 'own-page', 0, 'the metric target will be hit, says the page')`);
    const embedQuery = async () => Array.from<number>({ length: 1024 }).fill(0.01);
    const out = await hybridEvidence(storage, "metric target", { embedQuery, own: { source_ref: "own-doc", row_num: null } });
    expect(out).toContain("other-doc");
    expect(out).not.toContain("own-doc");
    const page = await hybridEvidence(storage, "metric target", { embedQuery, own: { source_ref: "notes/own", row_num: 1 } });
    expect(page).toContain("own-doc");
    expect(page).not.toContain("page-truth://notes/own");
  });

  it("does not take a date in the claim for a search window", async () => {
    await seedDoc("new-doc", "the metric target was finally hit this quarter");
    const out = await hybridEvidence(storage, "metric target will be hit in 1999", { embedQuery: async () => Array.from<number>({ length: 1024 }).fill(0.01), since: "1998-05-01" });
    expect(out).toContain("new-doc");
  });

  // Value: protects=a page that opts out of model reads (model-read-opt-out.ts) never reaches this phase's model; fails_when=the phase's selection stops applying the shared predicate; why_new=only quarantine was covered; seam=none
  it("leaves out evidence from a document that opts out of model reads", async () => {
    await seedDoc("open-doc", "the metric target was finally hit this quarter");
    await seedDoc("held-doc", "the metric target was quietly moved in a private thread");
    await engine.query(`UPDATE documents SET frontmatter = '{"ingest_tier":"private"}'::jsonb WHERE id = 'held-doc'`);
    const out = await hybridEvidence(storage, "metric target", { embedQuery: async () => Array.from<number>({ length: 1024 }).fill(0.01) });
    expect(out).toContain("open-doc");
    expect(out).not.toContain("held-doc");
  });

  it("reports no evidence when nothing matches", async () => {
    const out = await hybridEvidence(storage, "completely absent phrase", {
      embedQuery: async () => Array.from<number>({ length: 1024 }).fill(0.01),
    });
    expect(out).toContain("do not make up an outcome");
  });
});

describe("what is judged, and with what", () => {
  const ANSWER = `{"verdict":"correct","confidence":0.9,"reasoning":"r"}`;

  it("the judge is told the kind, whose it is, when it was made and how sure, and that a similar name is no evidence", async () => {
    await seedTake("t", { holder: "people/ann-example", since_date: "2023-11" });
    let sent: { system: string; user: string } | null = null;
    const seen: unknown[] = [];
    await gradeTakesPhase(engine, { evidenceFn: async (...args) => { seen.push(...args); return "e"; }, llmFn: async (i) => { sent = i; return { text: ANSWER, modelId: "fake" }; } });
    for (const part of ["claim t", "Kind: prediction", "Holder: people/ann-example", "Made on: 2023-11", "Weight: 0.7"]) expect(sent!.user).toContain(part);
    expect(sent!.system).toContain("merely resembles");
    expect(seen).toEqual(["claim t", "default", "2023-11", { source_ref: "d1", row_num: null, source_path: "/vault/d1.md" }]);
  });

  it("does not pay for a fact, nor for a claim whose deadline is still ahead", async () => {
    await seedTake("fact", { kind: "fact" });
    await seedTake("ahead", { until_date: "2999-12-31" });
    await seedTake("due", { until_date: "2024-12-31" });
    const judged: string[] = [];
    await gradeTakesPhase(engine, { evidenceFn: async (c) => { judged.push(c); return "e"; }, llmFn: fakeLlm(ANSWER) });
    expect(judged).toEqual(["claim due"]);
  });

  it("an unreadable answer is no verdict: the take waits, gives its place to the next one, and is given up after three", async () => {
    const id = await seedTake("bad");
    await seedTake("next");
    let bad = 0;
    const run = () => gradeTakesPhase(engine, { maxTakes: 1, evidenceFn: async () => "e", llmFn: async (i) => {
      if (!i.user.includes("claim bad")) return { text: ANSWER, modelId: "fake" };
      bad++;
      return { text: "no idea", modelId: "fake" };
    } });
    const first = await run();
    expect([first.gradesWritten, bad]).toEqual([0, 1]);
    expect(first.errors[0]).toContain("unreadable");
    expect((await run()).gradesWritten).toBe(1); // the next one
    expect((await run()).takesScanned).toBe(0);
    for (const expected of [2, 3, 3]) {
      await engine.query("UPDATE synth_failures SET next_eligible_at = now() - interval '1 minute' WHERE doc_id = $1 AND next_eligible_at <> 'infinity'", [`take:${id}`]);
      await run();
      expect(bad).toBe(expected);
    }
    expect((await engine.query("SELECT 1 FROM synth_take_grades WHERE take_id = $1", [id])).rows).toEqual([]);
  });

  it("a take judged by an older release is not judged again by the night", async () => {
    const id = await seedTake("t");
    await engine.query(`INSERT INTO synth_take_grades (take_id, prompt_version, evidence_signature, verdict, confidence, model_id) VALUES ($1, 'v0-older', 's', 'unresolvable', 0.2, 'm')`, [id]);
    let calls = 0;
    const r = await gradeTakesPhase(engine, { evidenceFn: async () => "e", llmFn: async () => { calls++; return { text: ANSWER, modelId: "fake" }; } });
    expect([r.takesScanned, calls]).toEqual([0, 0]);
  });
});
