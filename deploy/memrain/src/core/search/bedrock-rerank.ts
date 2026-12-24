/**
 * Cross-encoder rerank on the Bedrock Rerank API (bedrock-agent-runtime).
 *
 * The second provider behind `MEMRAIN_RERANK=1`, chosen with
 * `MEMRAIN_RERANK_PROVIDER=bedrock` (default `haiku`, the two-pass rerank in
 * two-pass.ts). A cross-encoder scores each candidate against the query, so the
 * order is deterministic for one input and the call is a single fixed-price
 * request instead of a generated index list.
 *
 * The default model, Amazon Rerank 1.0, is not offered in eu-west-1, so the call
 * goes to its own region (`MEMRAIN_RERANK_REGION`, default eu-central-1).
 *
 * Same contract as the Haiku rerank: it fails open (any error, the budget
 * refusal included, returns the input order and is written to the rerank
 * failure audit), it runs under MEMRAIN_RERANK_TIMEOUT_MS, and every call goes
 * through the spend ledger and its caps.
 */
import { BedrockAgentRuntimeClient, RerankCommand } from "@aws-sdk/client-bedrock-agent-runtime";
import type { ChunkScore } from "./dedup.ts";
import type { ChunkPayloadForRerank } from "./two-pass.ts";
import { hashQueryForAudit, logRerankFailure } from "./rerank-audit.ts";
import { bedrockClientConfig, withDeadline } from "../llm/gateway.ts";
import { trackedInvoke } from "../budget.ts";

/** Ledger label of this provider's calls. */
const SPEND_OP = "rerank-bedrock";

export const DEFAULT_BEDROCK_RERANK_MODEL = "amazon.rerank-v1:0";
export const DEFAULT_BEDROCK_RERANK_REGION = "eu-central-1";

/** Characters of each candidate sent to the model, as the Haiku rerank sends. */
const SNIPPET_CHARS = 600;

/**
 * Billing: one search unit is one query over up to 100 document chunks, and a
 * document counts one chunk per started 512 tokens. The response reports no
 * usage, so the units are computed from the request, counting a byte as a token
 * (no token is shorter than a byte): an upper bound that is also what gets booked.
 */
const DOCS_PER_UNIT = 100;
const TOKENS_PER_CHUNK = 512;

export type RerankProvider = "haiku" | "bedrock";

/** `MEMRAIN_RERANK_PROVIDER`: `bedrock`, else the Haiku two-pass rerank. */
export function rerankProvider(env: NodeJS.ProcessEnv = process.env): RerankProvider {
  return env.MEMRAIN_RERANK_PROVIDER?.trim().toLowerCase() === "bedrock" ? "bedrock" : "haiku";
}

export function bedrockRerankModel(): string {
  return process.env.MEMRAIN_RERANK_BEDROCK_MODEL?.trim() || DEFAULT_BEDROCK_RERANK_MODEL;
}

export function bedrockRerankRegion(): string {
  return process.env.MEMRAIN_RERANK_REGION?.trim() || DEFAULT_BEDROCK_RERANK_REGION;
}

function rerankTimeoutMs(): number {
  const n = Number(process.env.MEMRAIN_RERANK_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 5_000;
}

const clients = new Map<string, BedrockAgentRuntimeClient>();
function client(region: string, timeoutMs: number): BedrockAgentRuntimeClient {
  let c = clients.get(region);
  if (!c) {
    c = new BedrockAgentRuntimeClient({ region, ...bedrockClientConfig(timeoutMs) });
    clients.set(region, c);
  }
  return c;
}

/** Search units one request costs at most. */
export function searchUnits(query: string, documents: readonly string[]): number {
  const q = Buffer.byteLength(query, "utf8");
  const chunks = documents.reduce(
    (n, d) => n + Math.max(1, Math.ceil((q + Buffer.byteLength(d, "utf8")) / TOKENS_PER_CHUNK)),
    0,
  );
  return Math.max(1, Math.ceil(chunks / DOCS_PER_UNIT));
}

export interface BedrockRerankOptions {
  modelId?: string;
  region?: string;
  timeoutMs?: number;
  /** Test seam: a stub client. */
  client?: Pick<BedrockAgentRuntimeClient, "send">;
  /** Told of a failure the search hides by keeping the input order (the admin's Test button). */
  onFailure?: (err: unknown) => void;
}

export async function bedrockRerank<T extends ChunkPayloadForRerank>(
  query: string,
  hits: readonly ChunkScore<T>[],
  opts: BedrockRerankOptions = {},
): Promise<ChunkScore<T>[]> {
  if (hits.length <= 1) return [...hits];
  const modelId = opts.modelId ?? bedrockRerankModel();
  const region = opts.region ?? bedrockRerankRegion();
  const timeoutMs = opts.timeoutMs ?? rerankTimeoutMs();
  const documents = hits.map((h) => {
    const title = h.payload?.title ?? "";
    const text = (h.payload?.content ?? "").slice(0, SNIPPET_CHARS).replace(/\s+/g, " ");
    return title ? `${title}\n${text}` : text;
  });
  const units = searchUnits(query, documents);

  const audit = (reason: "timeout" | "parse" | "upstream", err: unknown): void => {
    opts.onFailure?.(err);
    logRerankFailure({
      model: modelId,
      reason,
      query_hash: hashQueryForAudit(query),
      doc_count: hits.length,
      // The error's name only: a provider message can quote the query back.
      error_summary: err instanceof Error ? err.name : "unknown",
    });
  };

  try {
    const results = await trackedInvoke(
      {
        operation: SPEND_OP,
        model: modelId,
        // Priced per search unit, carried on the output axis (budget.ts RERANK_PRICING).
        worstCase: { input: "", maxOutputTokens: units },
        maxAttempts: 1,
      },
      async (meter) => {
        const c = opts.client ?? client(region, timeoutMs);
        const resp = await withDeadline(timeoutMs, (signal) =>
          c.send(
            new RerankCommand({
              queries: [{ type: "TEXT", textQuery: { text: query } }],
              sources: documents.map((text) => ({
                type: "INLINE",
                inlineDocumentSource: { type: "TEXT", textDocument: { text } },
              })),
              rerankingConfiguration: {
                type: "BEDROCK_RERANKING_MODEL",
                bedrockRerankingConfiguration: {
                  numberOfResults: documents.length,
                  modelConfiguration: { modelArn: `arn:aws:bedrock:${region}::foundation-model/${modelId}` },
                },
              },
            }),
            { abortSignal: signal },
          ),
        ).catch((err: unknown) => {
          // Only an error the service itself returned proves the call was not
          // billed; any other failure after sending books the units.
          if (!(err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode) {
            meter.report({ inputTokens: 0, outputTokens: units });
          }
          throw err;
        });
        meter.report({ inputTokens: 0, outputTokens: units });
        return resp.results ?? [];
      },
    );
    return orderByRelevance(hits, results, (why) => audit("parse", why));
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
    audit(timedOut ? "timeout" : "upstream", err);
    return [...hits];
  }
}

/**
 * The hits in relevance order: highest score first, ties by input position, so
 * the same scores always give the same order. Candidates the response left out
 * follow in input order. Scores become rank scores (n..1), as the Haiku rerank
 * sets them, so the stages after the rerank see one shape from either provider;
 * the model's own score stays readable as `relevance`. An answer without one
 * usable result is reported through `onBad`: it ranked nothing.
 */
export function orderByRelevance<T>(
  hits: readonly ChunkScore<T>[],
  results: readonly { index?: number; relevanceScore?: number }[],
  onBad: (why: string) => void = () => {},
): ChunkScore<T>[] {
  const best = new Map<number, number>();
  for (const r of results) {
    const i = r.index;
    const s = r.relevanceScore;
    if (typeof i !== "number" || !Number.isInteger(i) || i < 0 || i >= hits.length || typeof s !== "number" || !Number.isFinite(s)) {
      continue;
    }
    if (!best.has(i)) best.set(i, s);
  }
  if (best.size === 0) {
    onBad("no usable result in the rerank response");
    return [...hits];
  }
  const ranked = [...best].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([i]) => i);
  const order = [...ranked, ...[...hits.keys()].filter((i) => !best.has(i))];
  return order.map((i, pos) => {
    const relevance = best.get(i);
    return { ...hits[i]!, score: hits.length - pos, ...(relevance === undefined ? {} : { relevance }) };
  });
}
