/**
 * Judging predictions again: a person sees the count and the top price first,
 * and nothing is paid for twice over the same evidence. Model calls are fakes.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetExhausted, currentWalletPath, worstCaseUsd } from "../src/core/budget.ts";
import { tryAcquireDbLock } from "../src/core/db-lock.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { Storage } from "../src/core/storage.ts";
import { judgeAgain, judgeAgainRun, planJudgeAgain } from "../src/core/synthesis/take-judge-again.ts";
import { GRADE_MAX_TOKENS, gradeTakesPhase, judgePrompt } from "../src/core/synthesis/takes.ts";
import { EVIDENCE_MAX_CHARS } from "../src/core/synthesis/take-evidence.ts";
import { DEFAULT_MODEL_ID } from "../src/core/embedding.ts";
import { truncationRetryCap } from "../src/core/llm/output-limits.ts";
import { resolveModel } from "../src/core/llm/resolve-model.ts";

let tmp: string;
let storage: Storage;
let engine: Engine;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-judge-again-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  engine = storage.engine();
  await engine.query("INSERT INTO documents (id, source_path, source_id) VALUES ('d1', '/vault/d1.md', 'default')");
});
afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(async () => {
  await engine.query("DELETE FROM synth_take_grades");
  await engine.query("DELETE FROM synth_takes");
});

async function take(key: string, verdict: string | null, extra: { kind?: string; until?: string; resolved?: boolean; version?: string; daysAgo?: number } = {}): Promise<void> {
  const { rows } = await engine.query<{ id: number }>(
    `INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, kind, weight, status, model_id, generated_at, until_date, resolved_at, resolved_quality, resolved_outcome)
     VALUES ($1, 'd1', 'h', 'v', $2, $3, 0.7, 'graded', 'm', now() - interval '400 days', $4, CASE WHEN $5 THEN now() END, CASE WHEN $5 THEN 'correct' END, CASE WHEN $5 THEN true END) RETURNING id`,
    [key, `claim ${key}`, extra.kind ?? "prediction", extra.until ?? null, extra.resolved ?? false]);
  if (verdict !== null) {
    await engine.query(
      `INSERT INTO synth_take_grades (take_id, prompt_version, evidence_signature, verdict, confidence, reasoning, model_id, generated_at)
       VALUES ($1, $2, 'old-evidence', $3, 0.5, 'r', 'm', now() - $4 * interval '1 day')`,
      [rows[0]!.id, extra.version ?? "v1-nova", verdict, extra.daysAgo ?? 40]);
  }
}
const again = async (agreed: { takes?: number; maxUsd?: number } = {}, opts: Parameters<typeof judgeAgain>[2] = {}) => {
  const run = await judgeAgain(engine, { takes: 100, maxUsd: 1, ...agreed }, opts);
  return run === "busy" ? run : run.done;
};
const answer = (verdict: string) => {
  const seen = { calls: 0, path: "" };
  return { seen, llmFn: async () => {
    seen.calls += 1;
    seen.path = currentWalletPath()?.role ?? "";
    return { text: `{"verdict":"${verdict}","confidence":0.9,"reasoning":"r"}`, modelId: "fake" };
  } };
};

describe("judging predictions again", () => {
  it("counts only what has a verdict nobody settled, and the night leaves them alone", async () => {
    await take("old", "correct");
    await take("undecided", "unresolvable", { version: "v2-dated-evidence" });
    await take("undecided-lately", "unresolvable", { version: "v2-dated-evidence", daysAgo: 2 });
    await take("decided", "correct", { version: "v2-dated-evidence" });
    await take("new", null);
    await take("fact", "correct", { kind: "fact" });
    await take("due-later", "correct", { until: "2999-01-01" });
    await take("settled", "correct", { resolved: true });
    const plan = await planJudgeAgain(engine);
    expect(plan.takes).toBe(2);
    expect(plan.about_usd!).toBeGreaterThan(0);
    expect(plan.max_usd!).toBeGreaterThan(plan.about_usd!);

    const night = answer("correct");
    expect((await gradeTakesPhase(engine, { evidenceFn: async () => "e", llmFn: night.llmFn })).takesScanned).toBe(1);
  });

  it("judges each once under its own spending name, and pays nothing when the evidence is the same", async () => {
    for (let i = 0; i < 30; i++) await take(`t${i}`, "unresolvable");
    const first = answer("unresolvable");
    const run = await again({}, { evidenceFn: async () => "new evidence", llmFn: first.llmFn });
    expect(run).toMatchObject({ looked_at: 30, judged: 30, errors: 0, stopped: false });
    expect(first.seen).toEqual({ calls: 30, path: "takes-judge-again" });
    expect((await planJudgeAgain(engine)).takes).toBe(0);

    await engine.query("UPDATE synth_take_grades SET generated_at = now() - interval '40 days'");
    expect((await planJudgeAgain(engine)).takes).toBe(30);
    const second = answer("correct");
    expect(await again({}, { evidenceFn: async () => "new evidence", llmFn: second.llmFn })).toMatchObject({ looked_at: 30, judged: 0 });
    expect(second.seen.calls).toBe(0);
    expect((await planJudgeAgain(engine)).takes).toBe(0);
  });

  it("ends at the first refusal of a spending limit", async () => {
    for (let i = 0; i < 3; i++) await take(`t${i}`, "unresolvable");
    let calls = 0;
    const run = await again({}, { evidenceFn: async () => "e", llmFn: async () => {
      calls += 1;
      throw new BudgetExhausted("cost", "the limit of this run is reached");
    } });
    expect(run).toMatchObject({ judged: 0, stopped: true });
    expect(calls).toBe(1);
    expect(judgeAgainRun()?.finished_at).not.toBeNull();
  });

  it("does not run twice at a time", async () => {
    const lock = await tryAcquireDbLock(engine, "takes-judge-again", 1);
    expect(await again()).toBe("busy");
    await lock!.release();
  });

  it("looks at no more than were in the price, also when others join meanwhile", async () => {
    for (let i = 0; i < 27; i++) await take(`t${i}`, "unresolvable");
    let joined = false;
    const run = await again({ takes: (await planJudgeAgain(engine)).takes }, { evidenceFn: async () => "e", llmFn: async () => {
      if (!joined) await take("late", "unresolvable");
      joined = true;
      return { text: '{"verdict":"correct","confidence":0.9,"reasoning":"r"}', modelId: "fake" };
    } });
    expect(run).toMatchObject({ looked_at: 27, judged: 27, stopped: false });
  });

  it("names a price that also covers the search for the evidence", async () => {
    await take("t", "unresolvable");
    const plan = await planJudgeAgain(engine);
    const model = resolveModel("utility");
    const input = judgePrompt({ claim_text: "x".repeat("claim t".length), kind: "prediction", holder: "x".repeat(200), weight: 0.5, made_on: "2000-01-01", due: "2000-01-01" }, "€".repeat(EVIDENCE_MAX_CHARS));
    const judge = [GRADE_MAX_TOKENS, truncationRetryCap(GRADE_MAX_TOKENS)!].reduce((sum, maxOutputTokens) => sum + worstCaseUsd({ operation: "grade_takes", model, worstCase: { input, maxOutputTokens } })!, 0);
    const search = worstCaseUsd({ operation: "embedding", model: DEFAULT_MODEL_ID, worstCase: { input: "€".repeat(300), maxOutputTokens: 0 } })!;
    expect(search).toBeGreaterThan(0);
    expect(plan.max_usd!).toBeCloseTo(judge + search, 9);
  });
});
