/**
 * `memrain eval longmemeval` — the LongMemEval-S benchmark, answered from
 * Memrain's retrieval and judged by Bedrock Claude (see
 * src/eval/longmemeval/harness.ts and docs/eval.md).
 *
 *   --dry-run [--max-usd N] [--limit N]       worst-case estimate, no paid call
 *   --out DIR --max-usd N [--limit N]         run, or resume the run in DIR
 *        [--answer-model ID] [--judge-model ID] [--dir CACHE]
 *   --out DIR --settle RESERVATION --usd N    record the billed amount of a call
 *                                             a crashed run never settled
 *   --retrieval-only                          lme-r: stop after retrieval and score
 *                                             evidence-session recall@5/@10 and
 *                                             nDCG@10; no answer or judge model,
 *                                             only embeddings are paid, and vectors
 *                                             are cached in the dataset directory so
 *                                             a repeat run costs nothing
 *
 *   --dataset PATH                            read questions from a local file in the
 *                                             LongMemEval format (e.g. a LoCoMo
 *                                             conversion) instead of the pinned set
 *
 * --limit N takes the first N questions in dataset file order, not a sample.
 *
 * `memrain eval locomo --in locomo10.json --out PATH --conversations a,b
 * [--custodian]` converts LoCoMo conversations into that format (locomo.ts);
 * the sealed conversations convert only with --custodian.
 *
 * Exit: 0 every selected question was scored; 1 refused, stopped (cap, price,
 * unsafe setting, bad dataset) or some questions were interrupted; 2 usage, a
 * mismatched ledger or a run directory in use; 75 a download or paid call
 * failed — try again later (the failed question is not repeated).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { convertLocomo, type LocomoSample } from "../eval/longmemeval/locomo.ts";
import {
  DatasetFetchError,
  LONGMEMEVAL_S_CLEANED,
  defaultCacheDir,
  ensureDataset,
  parseDataset,
  type LmeQuestion,
} from "../eval/longmemeval/dataset.ts";
import {
  ResumeMismatch,
  RunLocked,
  estimateLongMemEval,
  runLongMemEval,
  settleReservation,
  type LmeBedrock,
  type LmeModels,
} from "../eval/longmemeval/harness.ts";
import { bedrockBoundary } from "../eval/longmemeval/bedrock.ts";
import { withSpendLedger } from "./with-storage.ts";

export const EX_TEMPFAIL = 75;

export interface EvalLongMemEvalOptions {
  out?: string;
  maxUsd?: number;
  dryRun?: boolean;
  limit?: number;
  settle?: string;
  usd?: number;
  /** Dataset cache directory; defaults outside the repository. */
  cacheDir?: string;
  answerModel?: string;
  judgeModel?: string;
  retrievalOnly?: boolean;
  /** A local dataset file in the LongMemEval format, read instead of the pinned set. */
  datasetPath?: string;
  /** Seams for offline tests. */
  bedrock?: LmeBedrock;
  fetchFn?: typeof fetch;
  loadQuestions?: () => Promise<{ questions: LmeQuestion[]; dataset: { url: string; sha256: string } }>;
}

function usage(message: string): number {
  console.error(`memrain eval longmemeval: ${message}`);
  return 2;
}

export async function runEvalLongMemEval(opts: EvalLongMemEvalOptions): Promise<number> {
  if (opts.settle !== undefined) {
    if (!opts.out) return usage("--settle needs --out <run dir>");
    if (opts.usd === undefined || !Number.isFinite(opts.usd) || opts.usd < 0) {
      return usage("--settle needs --usd <billed amount>");
    }
    try {
      settleReservation(opts.out, opts.settle, opts.usd);
    } catch (e) {
      return usage(e instanceof Error ? e.message : String(e));
    }
    console.log(`settled ${opts.settle} at $${opts.usd}`);
    return 0;
  }
  if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit < 1)) {
    return usage("--limit must be a positive integer");
  }
  if (opts.maxUsd !== undefined && (!Number.isFinite(opts.maxUsd) || opts.maxUsd <= 0)) {
    return usage("--max-usd must be a positive number");
  }
  if (!opts.dryRun) {
    if (opts.maxUsd === undefined) return usage("a paid run needs --max-usd (use --dry-run to price it first)");
    if (!opts.out) return usage("a paid run needs --out <run dir>");
  }
  if (opts.retrievalOnly && (opts.answerModel || opts.judgeModel)) {
    return usage("--retrieval-only calls no answer or judge model; drop --answer-model / --judge-model");
  }
  const models: Partial<LmeModels> = {
    ...(opts.answerModel ? { answer: opts.answerModel } : {}),
    ...(opts.judgeModel ? { judge: opts.judgeModel } : {}),
  };

  let loaded: { questions: LmeQuestion[]; dataset: { url: string; sha256: string } };
  try {
    loaded = opts.loadQuestions
      ? await opts.loadQuestions()
      : opts.datasetPath
        ? loadLocal(opts.datasetPath)
        : await loadPinned(opts.cacheDir ?? defaultCacheDir(), opts.fetchFn);
  } catch (e) {
    console.error(`memrain eval longmemeval: ${e instanceof Error ? e.message : String(e)}`);
    return e instanceof DatasetFetchError ? EX_TEMPFAIL : 1;
  }

  try {
    if (opts.dryRun) {
      const estimate = estimateLongMemEval({
        questions: loaded.questions,
        models,
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
        ...(opts.maxUsd !== undefined ? { maxUsd: opts.maxUsd } : {}),
        ...(opts.retrievalOnly ? { retrievalOnly: true } : {}),
      });
      console.log(JSON.stringify({ dataset: loaded.dataset, ...(opts.retrievalOnly ? { mode: "retrieval-only" } : {}), ...estimate }, null, 2));
      return 0;
    }
    const run = () => runLongMemEval({
      questions: loaded.questions,
      dataset: loaded.dataset,
      outDir: opts.out!,
      maxUsd: opts.maxUsd!,
      models,
      bedrock: opts.bedrock ?? bedrockBoundary(),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      ...(opts.retrievalOnly ? { retrievalOnly: true, embedCacheDir: opts.cacheDir ?? defaultCacheDir() } : {}),
      log: (line) => console.error(`[longmemeval] ${line}`),
    });
    // A paid run counts against the owner's daily limit, in the owner's brain; one behind a test's own boundary opens none.
    const result = opts.bedrock ? await run() : await withSpendLedger(run);
    console.log(JSON.stringify({ outcome: result.outcome, ...(result.message ? { message: result.message } : {}), ...result.summary }, null, 2));
    if (result.outcome === "complete") return 0;
    console.error(`memrain eval longmemeval: stopped (${result.outcome}): ${result.message ?? ""}`);
    return result.outcome === "call_failed" ? EX_TEMPFAIL : 1;
  } catch (e) {
    console.error(`memrain eval longmemeval: ${e instanceof Error ? e.message : String(e)}`);
    return e instanceof ResumeMismatch || e instanceof RunLocked ? 2 : 1;
  }
}

/** A local file: the summary names it by file name and pins its bytes by sha256. */
function loadLocal(path: string): { questions: LmeQuestion[]; dataset: { url: string; sha256: string } } {
  const bytes = readFileSync(path);
  return {
    questions: parseDataset(bytes.toString("utf8")),
    dataset: { url: `file:${basename(path)}`, sha256: createHash("sha256").update(bytes).digest("hex") },
  };
}

export interface EvalLocomoOptions {
  in?: string;
  out?: string;
  conversations?: string;
  custodian?: boolean;
}

/** `eval locomo`: write the LongMemEval-format file and print what was skipped. */
export function runEvalLocomo(opts: EvalLocomoOptions): number {
  if (!opts.in || !opts.out || !opts.conversations) {
    console.error("memrain eval locomo: needs --in locomo10.json --out PATH --conversations conv-a,conv-b");
    return 2;
  }
  try {
    const samples = JSON.parse(readFileSync(opts.in, "utf8")) as LocomoSample[];
    const ids = opts.conversations.split(",").map((s) => s.trim()).filter(Boolean);
    const converted = convertLocomo(samples, ids, { custodian: opts.custodian === true });
    writeFileSync(opts.out, `${JSON.stringify(converted.questions)}\n`, { mode: 0o600 });
    console.log(JSON.stringify({ out: opts.out, questions: converted.questions.length, skipped: converted.skipped }, null, 2));
    return 0;
  } catch (e) {
    console.error(`memrain eval locomo: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

async function loadPinned(
  cacheDir: string,
  fetchFn: typeof fetch | undefined,
): Promise<{ questions: LmeQuestion[]; dataset: { url: string; sha256: string } }> {
  const path = await ensureDataset(LONGMEMEVAL_S_CLEANED, { cacheDir, ...(fetchFn ? { fetchFn } : {}) });
  return {
    questions: parseDataset(readFileSync(path, "utf8")),
    dataset: { url: LONGMEMEVAL_S_CLEANED.url, sha256: LONGMEMEVAL_S_CLEANED.sha256 },
  };
}
