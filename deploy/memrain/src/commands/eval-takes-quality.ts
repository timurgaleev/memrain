/**
 * `memrain eval takes-quality` — a paid Haiku-class judge scores a sample of
 * the brain's takes on the five-dimension rubric (src/eval/takes-quality.ts).
 *
 *   eval takes-quality --out DIR [--max-usd N] [--limit N]
 *   eval takes-quality --dry-run [--limit N]     the sample size and its worst case, no call
 *
 * Runs only when invoked; nothing schedules it. Every call is reserved on the
 * run directory's spend ledger, and --max-usd (default $0.05) caps the run.
 * A rerun with the same --out resumes and never judges a take twice.
 *
 * Exit: 0 complete; 1 stopped (cap, refused, call failed) or a bad directory;
 * 2 usage.
 */
import { Storage } from "../core/storage.ts";
import { loadConfig } from "../core/config.ts";
import { worstCaseUsd } from "../core/budget.ts";
import { DEFAULT_HAIKU_MODEL } from "../core/llm/haiku.ts";
import { withStorage } from "./with-storage.ts";
import { bedrockBoundary } from "../eval/longmemeval/bedrock.ts";
import type { LmeBedrock } from "../eval/longmemeval/harness.ts";
import {
  DEFAULT_MAX_USD,
  DEFAULT_SAMPLE,
  JUDGE_MAX_TOKENS,
  JUDGE_SYSTEM,
  MAX_SAMPLE,
  judgePrompt,
  runTakesQuality,
  sampleTakes,
  type TakeSample,
} from "../eval/takes-quality.ts";

export interface EvalTakesQualityOptions {
  out?: string;
  maxUsd?: number;
  limit?: number;
  dryRun?: boolean;
  configPath?: string;
  /** Seams for offline tests. */
  judge?: Pick<LmeBedrock, "converse">;
  loadTakes?: (limit: number) => Promise<TakeSample[]>;
}

export async function runEvalTakesQuality(opts: EvalTakesQualityOptions): Promise<number> {
  const limit = opts.limit ?? DEFAULT_SAMPLE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SAMPLE) {
    console.error(`memrain eval takes-quality: --limit must be an integer 1..${MAX_SAMPLE}`);
    return 2;
  }
  const maxUsd = opts.maxUsd ?? DEFAULT_MAX_USD;
  if (!Number.isFinite(maxUsd) || maxUsd <= 0) {
    console.error("memrain eval takes-quality: --max-usd must be a positive number");
    return 2;
  }
  if (!opts.dryRun && !opts.out) {
    console.error("memrain eval takes-quality: a paid run needs --out <run dir> (use --dry-run to price it first)");
    return 2;
  }
  if (opts.loadTakes) return judgeTakes(opts, await opts.loadTakes(limit), maxUsd);
  // The brain stays open for the whole run: the judge's calls are held and booked in its spend wallet.
  const storage = new Storage(loadConfig(opts.configPath));
  return withStorage(storage, async () => judgeTakes(opts, await sampleTakes(storage.engine(), limit), maxUsd));
}

async function judgeTakes(opts: EvalTakesQualityOptions, takes: TakeSample[], maxUsd: number): Promise<number> {
  if (opts.dryRun) {
    const worst = takes.reduce((sum, t) => sum + (worstCaseUsd({
      operation: "takes-quality", model: DEFAULT_HAIKU_MODEL, worstCase: { input: judgePrompt(t), cachedInput: JUDGE_SYSTEM, maxOutputTokens: JUDGE_MAX_TOKENS },
    }) ?? Number.NaN), 0);
    console.log(JSON.stringify({ takes: takes.length, model: DEFAULT_HAIKU_MODEL, max_usd: worst, cap_usd: maxUsd, cap_covers: worst <= maxUsd }, null, 2));
    return 0;
  }
  try {
    const result = await runTakesQuality({
      takes, outDir: opts.out!, maxUsd, judge: opts.judge ?? bedrockBoundary({}, "takes-quality"),
    });
    console.log(JSON.stringify({ outcome: result.outcome, ...(result.message ? { message: result.message } : {}), ...result.summary }, null, 2));
    return result.outcome === "complete" ? 0 : 1;
  } catch (e) {
    console.error(`memrain eval takes-quality: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}
