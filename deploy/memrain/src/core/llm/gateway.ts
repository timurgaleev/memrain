/**
 * LLM gateway helpers. memrain is Bedrock-only, so multi-provider recipes,
 * capability classification, and stop-reason machinery don't apply here;
 * retry/backoff/timeout are delegated to the AWS SDK (tuned in the haiku.ts /
 * sonnet.ts client factories). What this adds: a per-process inflight
 * concurrency cap so the many synthesis phases that fan out in parallel can't
 * stampede Bedrock, plus an availability probe.
 */

import { NodeHttpHandler } from "@smithy/node-http-handler";
import { noteWriteTiming } from "../write-timing.ts";
import { classifyBedrockError } from "./bedrock-errors.ts";

const DEFAULT_MAX_INFLIGHT = 4;

function maxInflight(): number {
  const n = Number.parseInt(process.env.MEMRAIN_LLM_MAX_INFLIGHT ?? "", 10);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_INFLIGHT;
}

let active = 0;
const waiters: Array<() => void> = [];

/**
 * Run `fn` under the per-process inflight cap (`MEMRAIN_LLM_MAX_INFLIGHT`, default
 * 4). Excess callers queue FIFO until a slot frees. Per-process only (like
 * throttle.ts) — under multi-container scale-out it under-throttles, which is
 * acceptable on the single EC2.
 */
export async function withInflightCap<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= maxInflight()) {
    const waitStart = performance.now();
    await new Promise<void>((resolve) => waiters.push(resolve));
    noteWriteTiming("queueMs", performance.now() - waitStart);
  }
  active++;
  try {
    return await fn();
  } finally {
    active--;
    const next = waiters.shift();
    if (next) next();
  }
}

/**
 * Keyword-only mode (`MEMRAIN_KEYWORD_ONLY=1`): the brain runs without AWS.
 * Nothing is embedded and no model is invoked; search is keyword-only, and every
 * paid call is refused at `trackedInvoke` before it is sent.
 */
export function keywordOnlyMode(
  raw: string | undefined = process.env.MEMRAIN_KEYWORD_ONLY,
): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

/** Cheap probe that a Bedrock call could plausibly authenticate (region/creds
 *  present). Not a live reachability check. */
export function isLlmAvailable(): boolean {
  if (keywordOnlyMode()) return false;
  return !!(
    process.env.AWS_REGION ||
    process.env.AWS_PROFILE ||
    process.env.AWS_ACCESS_KEY_ID
  );
}

const DEFAULT_REGION = "eu-west-1";

/**
 * Resolve the AWS region for a Bedrock/SDK client. A compose passthrough like
 * `AWS_REGION=${AWS_REGION}` injects an EMPTY string when the var is unset, and
 * `?? "eu-west-1"` (empty string isn't nullish) would hand the SDK region `""` —
 * which fails every call. Trim-empty-is-unset falls back to the default instead.
 */
export function awsRegion(raw: string | undefined = process.env.AWS_REGION): string {
  return raw?.trim() || DEFAULT_REGION;
}

const DEFAULT_LLM_TIMEOUT_MS = 30_000;

/**
 * Resolve the Bedrock request timeout in ms (`MEMRAIN_LLM_TIMEOUT_MS`). Mirrors
 * `maxInflight`: an empty or non-numeric value falls back to 30s. Without this
 * guard `Number("")` is 0, which the SDK reads as "no timeout" and lets a hung
 * connection hang forever.
 */
export function llmRequestTimeoutMs(
  raw: string | undefined = process.env.MEMRAIN_LLM_TIMEOUT_MS,
): number {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_LLM_TIMEOUT_MS;
}

/** A per-call-kind timeout: its own knob, else `MEMRAIN_LLM_TIMEOUT_MS` if set,
 *  else the kind's own default. */
function kindTimeoutMs(kindRaw: string | undefined, kindDefault: number): number {
  const own = Number.parseInt(kindRaw ?? "", 10);
  if (Number.isInteger(own) && own > 0) return own;
  const shared = Number.parseInt(process.env.MEMRAIN_LLM_TIMEOUT_MS ?? "", 10);
  return Number.isInteger(shared) && shared > 0 ? shared : kindDefault;
}

/** Utility-tier chat (Haiku): short prompts, short answers. */
export function utilityTimeoutMs(): number {
  return kindTimeoutMs(process.env.MEMRAIN_LLM_UTILITY_TIMEOUT_MS, DEFAULT_LLM_TIMEOUT_MS);
}

/**
 * Reasoning-tier chat (Sonnet). Longer by default: until request timeouts were
 * made to throw, a long generation simply ran on past 30 s, and it must not
 * start failing just because the limit became real.
 */
export function reasoningTimeoutMs(): number {
  return kindTimeoutMs(process.env.MEMRAIN_LLM_REASONING_TIMEOUT_MS, 120_000);
}

/**
 * Converse does not stream, so the socket stays silent until the WHOLE answer
 * is generated: a call allowed 8000 output tokens legitimately takes minutes. A
 * fixed timeout would cut exactly those calls, and the SDK would then re-send
 * them — each attempt generating, and likely billing, in full. So a chat call's
 * timeout is its tier's base plus a per-token allowance for the output it may
 * produce (25 ms/token ≈ 40 tokens/s, well under what either tier sustains).
 * A genuinely hung request still ends; a long one no longer does.
 */
export function chatTimeoutMs(baseMs: number, maxTokens: number): number {
  return baseMs + Math.max(0, maxTokens) * 25;
}

/**
 * Wall clock for an optional LLM step on the SEARCH path (intent, query
 * expansion). Both fail open, so a slow answer is worth less than none: the
 * search must not wait out a chat timeout. Rerank has its own knob,
 * `MEMRAIN_RERANK_TIMEOUT_MS`, with the same 5 s default.
 */
export const SEARCH_LLM_BUDGET_MS = 5_000;

/**
 * Bound a whole SDK operation — every attempt AND the pauses between them — to
 * `ms`. An `abortSignal` alone only reaches the HTTP handler: the SDK's retry
 * backoff, a server's Retry-After and adaptive mode's rate-limit wait all
 * ignore it, so a throttled call can outlive its signal by many seconds. The
 * race returns on time; the abort stops any attempt that has not gone out yet.
 */
export async function withDeadline<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      // Named like the SDK's own timeout: the attempt may already have reached
      // the model, and the spend ledger keeps its hold on that name.
      const err = new Error(`operation exceeded its ${ms} ms deadline`);
      err.name = "TimeoutError";
      reject(err);
    }, ms);
  });
  const work = run(controller.signal);
  // The loser of the race still settles later; it must not surface as an
  // unhandled rejection.
  work.catch(() => {});
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Titan embeddings: one short input, a fixed-size vector back. */
export function embedTimeoutMs(): number {
  return kindTimeoutMs(process.env.MEMRAIN_EMBED_TIMEOUT_MS, 10_000);
}

/**
 * Transport settings every Bedrock client in memrain shares. The client sends
 * one attempt: the spend wallet (`trackedInvoke`) retries throttles, 5xx and
 * timeouts itself and holds each attempt's worst case, since an SDK retry would
 * bill again outside the wallet's single hold. Adaptive mode still slows the
 * send rate after a throttle. `throwOnRequestTimeout` is what makes the timeout
 * real: without it the handler only logs a warning and the request keeps
 * running — which is how a write reached 116 s.
 */
export function bedrockClientConfig(timeoutMs: number): {
  maxAttempts: number;
  retryMode: "adaptive";
  requestHandler: NodeHttpHandler;
} {
  return {
    maxAttempts: 1,
    retryMode: "adaptive",
    requestHandler: new NodeHttpHandler({ requestTimeout: timeoutMs, throwOnRequestTimeout: true }),
  };
}

const CLAUDE_5 = /claude-(?:haiku|sonnet|opus|fable|mythos)-5/;

/**
 * The per-model half of a Converse request. Claude 5-generation models reject a
 * non-default temperature with a 400, so it is dropped for them. They also
 * think by default, which bills output tokens on calls that only want a short
 * answer: Haiku 5.x and Sonnet 5 take `disabled`, Sonnet 5.5 refuses it and
 * takes `between_tools` instead. Opus 5.5, Opus 5.6, Sonnet 5.6 and Fable
 * cannot turn thinking off. The thinking of the first three still counts
 * against `maxTokens` and runs at `medium` effort by default, so they are asked
 * for `low` effort (`output_config.effort`, the only control they take; there
 * is no separate thinking budget). Fable keeps the model default. Older models
 * keep the caller's temperature. The 5.6 fields follow the published model
 * cards and are not yet proven by a call.
 */
export function generationFields(
  modelId: string,
  maxTokens: number,
  temperature: number,
): {
  inferenceConfig: { maxTokens: number; temperature?: number };
  additionalModelRequestFields?: { thinking: { type: string } } | { output_config: { effort: string } };
} {
  const id = modelId.toLowerCase();
  if (!CLAUDE_5.test(id)) return { inferenceConfig: { maxTokens, temperature } };
  const thinkingOff = id.includes("claude-sonnet-5-5")
    ? "between_tools"
    : /claude-(?:haiku|sonnet)-5/.test(id) ? "disabled" : undefined;
  if (/claude-(?:opus-5-5|(?:opus|sonnet)-5-6)/.test(id)) {
    return { inferenceConfig: { maxTokens }, additionalModelRequestFields: { output_config: { effort: "low" } } };
  }
  return {
    inferenceConfig: { maxTokens },
    ...(thinkingOff ? { additionalModelRequestFields: { thinking: { type: thinkingOff } } } : {}),
  };
}

const cacheRefusals = new Map<string, number>();

/**
 * Record that a model rejected the prompt-cache `cachePoint` and the call was
 * retried uncached. The retry keeps the call working, so without this nothing
 * shows that every call to that model now pays the full input rate: count it
 * per model, and warn on the first refusal in the process.
 */
export function noteCacheRefused(modelId: string, err: unknown): void {
  const n = (cacheRefusals.get(modelId) ?? 0) + 1;
  cacheRefusals.set(modelId, n);
  if (n === 1) {
    const why = err instanceof Error ? err.message : String(err);
    console.warn(`[llm] WARN: ${modelId} refused the prompt-cache marker; retrying uncached (${why})`);
  }
}

/**
 * Send with a prompt-cache marker, and once more without it when the model or
 * region rejects the request: caching saves money, the call must work without
 * it. Each `send` is a paid call of its own, so the second one is held and
 * checked against the limits of the moment it leaves; the rejected one cost
 * nothing.
 */
export async function withUncachedFallback<T>(modelId: string, send: (withCache: boolean) => Promise<T>): Promise<T> {
  try {
    return await send(true);
  } catch (err) {
    // An unknown model is refused with the same error, marker or not.
    if ((err as { name?: unknown } | null)?.name !== "ValidationException" || classifyBedrockError(err) === "model_not_found") throw err;
    const result = await send(false);
    // Counted only once the unmarked request is accepted: then the marker is what was refused.
    noteCacheRefused(modelId, err);
    return result;
  }
}

/** How many calls to `modelId` this process retried uncached after a refused `cachePoint`. */
export function cacheRefusalCount(modelId: string): number {
  return cacheRefusals.get(modelId) ?? 0;
}

/** The first text block of a Converse reply. A model that thinks puts its
 *  reasoning block first, so `content[0]` is not always the answer. */
export function responseText(
  content: ReadonlyArray<{ text?: string }> | undefined,
): string | undefined {
  return content?.find(b => typeof b.text === "string")?.text;
}
