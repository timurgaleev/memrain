/**
 * Judging again the predictions that already have a verdict, started by a
 * person and never by the night: it costs money and can change scores people
 * have read. In it are verdicts from an older version of the question, and
 * "cannot be decided" ones older than a month, by when something may have
 * happened. A take whose evidence is the same as last time costs no model call.
 *
 * The whole run is held under the maximum the person was shown.
 */
import { costUsd, runInWallet, worstCaseUsd } from "../budget.ts";
import { startLockHeartbeat, tryAcquireDbLock } from "../db-lock.ts";
import type { Engine } from "../engine/interface.ts";
import { DEFAULT_MODEL_ID as EMBED_MODEL } from "../embedding.ts";
import { truncationRetryCap } from "../llm/output-limits.ts";
import { resolveModel } from "../llm/resolve-model.ts";
import { EVIDENCE_MAX_CHARS, EVIDENCE_QUERY_CHARS } from "./take-evidence.ts";
import { countTakesToJudge, GRADE_MAX_TOKENS, gradeTakesPhase, judgePrompt, type GradeTakesOptions } from "./takes.ts";

const ROLE = "takes-judge-again";
const LOCK_ID = "takes-judge-again";
const LOCK_TTL_MINUTES = 5;
const BATCH = 25;

export interface JudgeAgainPlan {
  takes: number;
  /** What it will likely cost, and the most it can. Null when the model has no price, and then it does not run. */
  about_usd: number | null;
  max_usd: number | null;
}

export interface JudgeAgainRun {
  started_at: string;
  finished_at: string | null;
  looked_at: number;
  judged: number;
  errors: number;
  /** It ended at a spending limit, with takes left. */
  stopped: boolean;
}

/** The run of this server: under way, or its last. */
let lastRun: JudgeAgainRun | null = null;
export const judgeAgainRun = (): JudgeAgainRun | null => lastRun;

export async function planJudgeAgain(engine: Engine): Promise<JudgeAgainPlan> {
  const model = resolveModel("utility");
  const { takes, longestClaim } = await countTakesToJudge(engine, { again: true, model });
  const ask = (claim: number, evidence: string) =>
    judgePrompt({ claim_text: "x".repeat(claim), kind: "prediction", holder: "x".repeat(200), weight: 0.5, made_on: "2000-01-01", due: "2000-01-01" }, evidence);
  // A cut-off answer is asked for once more with more room. A character is three bytes at most, and a token one at least.
  const input = ask(longestClaim, "€".repeat(EVIDENCE_MAX_CHARS));
  const most = (maxOutputTokens: number) => worstCaseUsd({ operation: "grade_takes", model, worstCase: { input, maxOutputTokens } });
  const first = most(GRADE_MAX_TOKENS);
  const retry = most(truncationRetryCap(GRADE_MAX_TOKENS) ?? 0);
  // Finding the evidence pays for the vector of the question, before it is known whether the judge must be asked.
  const search = worstCaseUsd({ operation: "embedding", model: EMBED_MODEL, worstCase: { input: "€".repeat(EVIDENCE_QUERY_CHARS), maxOutputTokens: 0 } });
  if (first === null || retry === null || search === null) return { takes, about_usd: null, max_usd: null };
  const likely = costUsd(model, { inputTokens: Math.ceil(ask(200, "x".repeat(EVIDENCE_MAX_CHARS / 2)).length / 4), outputTokens: 150 });
  return { takes, about_usd: takes * likely, max_usd: takes * (search + first + retry) };
}

/**
 * Judges them: no more takes and no more money than the person agreed to. Answers once the run has started, or "busy"
 * while another one, here or on another server, is under way; `done` is its end.
 */
export async function judgeAgain(
  engine: Engine, agreed: { takes: number; maxUsd: number }, opts: Pick<GradeTakesOptions, "llmFn" | "evidenceFn"> = {},
): Promise<{ done: Promise<JudgeAgainRun> } | "busy"> {
  const lock = await tryAcquireDbLock(engine, LOCK_ID, LOCK_TTL_MINUTES);
  if (lock === null) return "busy";
  const beat = startLockHeartbeat(lock);
  const run: JudgeAgainRun = { started_at: new Date().toISOString(), finished_at: null, looked_at: 0, judged: 0, errors: 0, stopped: false };
  lastRun = run;
  const work = async (): Promise<JudgeAgainRun> => {
    try {
      await runInWallet({ role: ROLE, runCapUsd: agreed.maxUsd }, async () => {
        for (let afterId = 0; !beat.signal.aborted;) {
          // One that became due for it meanwhile was not in the price.
          if (run.looked_at >= agreed.takes) return;
          const r = await gradeTakesPhase(engine, { ...opts, again: true, ensemble: false, afterId, maxTakes: Math.min(BATCH, agreed.takes - run.looked_at) });
          run.looked_at += r.takesScanned;
          run.judged += r.gradesWritten;
          run.errors += r.errors.length;
          run.stopped = r.stopped;
          if (r.stopped || r.lastId === null) return;
          afterId = r.lastId;
        }
        run.stopped = true;
      });
      return run;
    } finally {
      run.finished_at = new Date().toISOString();
      beat.stop();
      await lock.release().catch(() => { /* it expires by itself */ });
    }
  };
  return { done: work() };
}
