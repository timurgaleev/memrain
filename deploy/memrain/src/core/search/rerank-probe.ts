/**
 * The admin's "Test" for search result ranking: one real rerank call over two
 * made-up passages through the same code a search uses (two-pass.ts for
 * Haiku, bedrock-rerank.ts for Amazon Rerank), with the failure a search would
 * hide behind its input order reported in plain words. The call is booked in
 * the spend ledger like any rerank.
 *
 * Also the price of each choice per 1000 searches, from the pricing tables.
 */
import type { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import type { BedrockAgentRuntimeClient } from "@aws-sdk/client-bedrock-agent-runtime";
import { costUsd } from "../budget.ts";
import { resolveModel } from "../llm/resolve-model.ts";
import { awsRegion } from "../llm/gateway.ts";
import { rerank } from "./two-pass.ts";
import { bedrockRerank, bedrockRerankModel, bedrockRerankRegion } from "./bedrock-rerank.ts";

export type RerankChoice = "haiku" | "bedrock";

export type ProbeResult = { ok: true; model: string; region: string; ms: number } | { ok: false; model: string; region: string; problem: string };

const HITS = [
  { chunkId: "probe-a", documentId: "probe-a", score: 2, payload: { title: "Train timetable", content: "The morning train leaves at 07:40 from platform 2.", sourcePath: "probe/a" } },
  { chunkId: "probe-b", documentId: "probe-b", score: 1, payload: { title: "Lunch menu", content: "Soup of the day is tomato; the cafe opens at noon.", sourcePath: "probe/b" } },
];
const QUERY = "when does the soup get served";

/** An AWS error in words the owner can act on. */
export function probeProblem(err: unknown, model: string, region: string): string {
  const name = err instanceof Error ? err.name : "";
  const message = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").slice(0, 300);
  if (name === "AccessDeniedException") {
    return `No permission to call ${model} in ${region}. Allow this server's AWS role to use it there (bedrock:Rerank and bedrock:InvokeModel on the model). AWS said: ${message}`;
  }
  if (name === "UnrecognizedClientException" || name === "CredentialsProviderError" || /credential/i.test(name)) {
    return `This server has no usable AWS credentials for ${region}. AWS said: ${message}`;
  }
  if (name === "ResourceNotFoundException" || (name === "ValidationException" && /model/i.test(message))) {
    return `${model} is not available in ${region}, or the model access is not turned on in the Bedrock console there. AWS said: ${message}`;
  }
  if (name === "AbortError" || name === "TimeoutError") return `No answer from ${region} within the rerank time limit.`;
  if (name === "ThrottlingException") return `AWS is limiting calls in ${region} right now; try again in a minute.`;
  if (name === "OperationError" || /budget|cap/i.test(message)) return `A spending limit refused the call: ${message}`;
  return `${name || "Error"}: ${message}`;
}

export interface ProbeOptions {
  /** Test seams: stub clients. */
  haikuClient?: BedrockRuntimeClient;
  bedrockClient?: Pick<BedrockAgentRuntimeClient, "send">;
}

/** One rerank call with the chosen provider; ok, or the exact problem. */
export async function probeRerank(choice: RerankChoice, opts: ProbeOptions = {}): Promise<ProbeResult> {
  const model = choice === "bedrock" ? bedrockRerankModel() : resolveModel("utility", undefined, "rerank");
  const region = choice === "bedrock" ? bedrockRerankRegion() : awsRegion();
  let failure: unknown = null;
  const onFailure = (err: unknown) => {
    failure ??= err;
  };
  const started = Date.now();
  try {
    if (choice === "bedrock") await bedrockRerank(QUERY, HITS, { onFailure, ...(opts.bedrockClient ? { client: opts.bedrockClient } : {}) });
    else await rerank(QUERY, HITS, { onFailure, ...(opts.haikuClient ? { client: opts.haikuClient } : {}) });
  } catch (err) {
    failure ??= err;
  }
  if (failure !== null) return { ok: false, model, region, problem: probeProblem(failure, model, region) };
  return { ok: true, model, region, ms: Date.now() - started };
}

// A typical search reranks about 20 candidates of up to 600 characters: about 3300 tokens in, 60 out.
const TYPICAL_HAIKU = { inputTokens: 3300, outputTokens: 60 };

/** What each choice costs per 1000 searches, in USD; null when the model has no price. */
export function rerankCostPer1000(): Record<RerankChoice, number | null> {
  const haikuModel = resolveModel("utility", undefined, "rerank");
  const haiku = costUsd(haikuModel, TYPICAL_HAIKU);
  // One search unit per search (up to 100 passages), priced on the output axis (budget.ts RERANK_PRICING).
  const bedrock = costUsd(bedrockRerankModel(), { inputTokens: 0, outputTokens: 1 });
  return { haiku: haiku > 0 ? haiku * 1000 : null, bedrock: bedrock > 0 ? bedrock * 1000 : null };
}
