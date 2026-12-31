/**
 * Bedrock Claude (Sonnet) call helper — the paid, higher-reasoning tier for
 * fact extraction and the opt-in paid slices. Mirrors the Haiku utility helper's
 * ConverseCommand shape but returns token usage so the BudgetTracker can price
 * each call.
 *
 * memrain runs the Claude Haiku utility tier everywhere EXCEPT this
 * higher-reasoning path (conversation→facts + the opt-in slices), where the
 * operator chose Sonnet for the notability/salience judgment Haiku is weaker at.
 * Sonnet runs through the SAME Bedrock account as Titan/Haiku — notes never leave
 * AWS — via an EU cross-region inference profile (`eu.anthropic.*`). The exact
 * profile id is config (`MEMRAIN_FACTS_MODEL`); confirm the version suffix in the
 * Bedrock console and widen `terraform/iam.tf` bedrock:InvokeModel to that ARN.
 */
import {
  BedrockRuntimeClient,
  ConverseCommand,
  type SystemContentBlock,
} from "@aws-sdk/client-bedrock-runtime";
import { resolveModel, type ModelFeature } from "./resolve-model.ts";
import {
  awsRegion,
  bedrockClientConfig,
  chatTimeoutMs,
  generationFields,
  reasoningTimeoutMs,
  responseText,
  withUncachedFallback,
} from "./gateway.ts";
import { chargeableUsage, countedUsage, reportedCostUsd, trackedInvoke, type ReportedUsage } from "../budget.ts";

/** EU cross-region inference profile for Claude Sonnet 5.5 (no version suffix).
 *  Override via MEMRAIN_FACTS_MODEL (e.g. `eu.anthropic.claude-haiku-5-5` for
 *  the cheaper tier). */
export const DEFAULT_SONNET_MODEL = "eu.anthropic.claude-sonnet-5-5";

export interface SonnetCallInput {
  system: string;
  user: string;
  maxTokens: number;
  temperature?: number;
  /** The caller's cancellation: once aborted, nothing more is sent. */
  signal?: AbortSignal;
}

export interface SonnetUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface SonnetCallResult {
  text: string;
  modelId: string;
  /** Prompt-cache tokens already folded in at their rates (`chargeableUsage`), so a BudgetTracker prices it right. */
  usage: SonnetUsage;
  /** What the ledger charged, from the counts as they came: folded into `usage` they may fall into another price tier. Null when the answer left out a count. */
  costUsd?: number | null;
  /**
   * Bedrock Converse's `stopReason` — "end_turn", "max_tokens",
   * "stop_sequence", … A caller that parses structured output needs it to tell
   * a complete answer from one the output cap cut in half. Optional so the
   * injected test seams that predate it keep typechecking.
   */
  stopReason?: string;
}

/** Converse's stop reason when the model ran into the output-token cap. */
export const STOP_REASON_MAX_TOKENS = "max_tokens";

/** Injectable seam — production wires `callSonnet`; tests pass a fake. */
export type SonnetFn = (input: SonnetCallInput) => Promise<SonnetCallResult>;

const _clients = new Map<string, BedrockRuntimeClient>();
function client(region: string): BedrockRuntimeClient {
  let c = _clients.get(region);
  if (!c) {
    c = new BedrockRuntimeClient({ region, ...bedrockClientConfig(reasoningTimeoutMs()) });
    _clients.set(region, c);
  }
  return c;
}

export interface CallSonnetOptions {
  modelId?: string;
  region?: string;
  /**
   * Feature label this call's cost is booked under in the spend ledger — the
   * same name the caller gives its BudgetTracker, so cap and ledger agree on
   * whose dollar it is. Unnamed callers land in the tier bucket below.
   */
  operation?: string;
  /**
   * Call site with a model key of its own (`MEMRAIN_<FEATURE>_MODEL`), checked
   * between an explicit `modelId` and `MEMRAIN_FACTS_MODEL`.
   */
  feature?: ModelFeature;
  /** Override the Bedrock client. `SonnetFn` is the seam for faking the CALL;
   *  this is the seam for exercising the transport itself without a network. */
  client?: BedrockRuntimeClient;
  /** How many attempts the spend wallet may make (default: the wallet's). */
  maxAttempts?: number;
}

/** Ledger label for a reasoning-tier call whose caller didn't name itself. */
export const DEFAULT_REASONING_SPEND_OP = "reasoning-llm";

/**
 * Resolve the paid-tier model id. Precedence: an explicit override → the
 * feature's own env (`MEMRAIN_<FEATURE>_MODEL`, when `feature` is given) → the
 * `MEMRAIN_FACTS_MODEL` env → the built-in default. Uses `||` (not `??`) so an
 * EMPTY-STRING env value — what a `${MEMRAIN_FACTS_MODEL:-}` docker-compose
 * passthrough injects when the operator hasn't set it — is treated as "unset"
 * and falls through to the real default. An empty model id would otherwise be
 * unpriced, and the budget guard would refuse to spend (silent "budget
 * exhausted before the call"). Every paid slice resolves its model through here.
 */
export function resolveFactsModel(override?: string, feature?: ModelFeature): string {
  return resolveModel("reasoning", override, feature);
}

/**
 * The system blocks of a reasoning call: with `withCache`, the system prompt
 * followed by a Converse `cachePoint`, so calls that share an instruction read
 * it from the prompt cache instead of paying the full input rate each time.
 * A prefix under the model's cache minimum is simply not cached; the call is
 * unchanged.
 */
export function systemBlocks(system: string, withCache: boolean): SystemContentBlock[] {
  return withCache ? [{ text: system }, { cachePoint: { type: "default" } }] : [{ text: system }];
}

/** Production Sonnet call. Throws on any Bedrock/network error — the caller's
 *  budget loop decides whether to record a pessimistic cost and stop. */
export async function callSonnet(
  input: SonnetCallInput,
  opts: CallSonnetOptions = {},
): Promise<SonnetCallResult> {
  const region = opts.region ?? awsRegion();
  const modelId = resolveFactsModel(opts.modelId, opts.feature);
  const c = opts.client ?? client(region);
  const send = (withCache: boolean): Promise<SonnetCallResult> => trackedInvoke(
    {
      operation: opts.operation ?? DEFAULT_REASONING_SPEND_OP,
      model: modelId,
      // The system prompt may be written to the cache (~125% of the input rate).
      worstCase: { input: input.user, cachedInput: input.system, maxOutputTokens: input.maxTokens },
      slot: true,
      ...(opts.maxAttempts !== undefined ? { maxAttempts: opts.maxAttempts } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    },
    async (meter) => {
      const resp = await c.send(
        new ConverseCommand({
          modelId,
          system: systemBlocks(input.system, withCache),
          messages: [{ role: "user", content: [{ text: input.user }] }],
          ...generationFields(modelId, input.maxTokens, input.temperature ?? 0),
        }),
        // Not handed the signal: a request on its way is billed anyway, and only its answer says how much.
        { requestTimeout: chatTimeoutMs(reasoningTimeoutMs(), input.maxTokens) },
      );
      const text = responseText(resp.output?.message?.content) ?? "";
      const u = resp.usage;
      const reported: ReportedUsage = {
        inputTokens: u?.inputTokens ?? 0,
        outputTokens: u?.outputTokens ?? 0,
        ...(u?.cacheReadInputTokens != null ? { cacheReadInputTokens: u.cacheReadInputTokens } : {}),
        ...(u?.cacheWriteInputTokens != null ? { cacheWriteInputTokens: u.cacheWriteInputTokens } : {}),
      };
      meter.report(u);
      return {
        text,
        modelId,
        usage: chargeableUsage(reported),
        costUsd: countedUsage(u) ? reportedCostUsd(modelId, reported) : null,
        ...(resp.stopReason ? { stopReason: resp.stopReason } : {}),
      };
    },
  );
  return withUncachedFallback(modelId, send);
}

export function resolveSonnetFn(
  injected: SonnetFn | undefined,
  opts: CallSonnetOptions = {},
): SonnetFn {
  return injected ?? ((input) => callSonnet(input, opts));
}
