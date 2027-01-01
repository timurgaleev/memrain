/**
 * The order a reranker gave, in this process, for a short while. The next part
 * of a long answer, or the same question asked again with a filter the query
 * cache does not hold, runs the whole search a second time; without this it
 * would pay the reranker a second time for the same candidates.
 *
 * The key is a hash of the model, the question and every candidate's text, in
 * order, so a changed page or another caller's candidates never meet. Only
 * positions and scores are kept, never text. A failed call is not kept.
 */
import { createHash } from "node:crypto";
import type { ChunkScore } from "./dedup.ts";
import type { ChunkPayloadForRerank } from "./two-pass.ts";

export const RERANK_ORDER_MS = 15 * 60_000;
const RERANK_ORDER_MAX = 200;

type Place = { from: number; score: number; relevance?: number };
const orders = new Map<string, { places: Place[]; at: number }>();

/** `rank(query, hits)`, or the order it gave for exactly this input before. */
export async function cachedRerank<T extends ChunkPayloadForRerank>(
  model: string,
  query: string,
  hits: ChunkScore<T>[],
  rank: (onFailure: (error?: unknown) => void) => Promise<ChunkScore<T>[]>,
  onFailure: (error?: unknown) => void,
): Promise<ChunkScore<T>[]> {
  if (hits.length <= 1) return rank(onFailure);
  const key = createHash("sha256")
    .update(JSON.stringify([model, query, hits.map((h) => [h.chunkId, h.payload?.title ?? "", h.payload?.sourcePath ?? "", h.payload?.content ?? ""])]))
    .digest("hex");
  const known = orders.get(key);
  if (known && Date.now() - known.at < RERANK_ORDER_MS) {
    return known.places.map(({ from, ...scores }) => ({ ...hits[from]!, ...scores }));
  }
  let failed = false;
  const ranked = await rank((error) => { failed = true; onFailure(error); });
  const at = new Map(hits.map((h, i) => [h.chunkId, i] as const));
  if (!failed && ranked.length === hits.length && ranked.every((h) => at.has(h.chunkId))) {
    orders.delete(key);
    if (orders.size >= RERANK_ORDER_MAX) orders.delete(orders.keys().next().value!);
    orders.set(key, {
      at: Date.now(),
      places: ranked.map((h) => ({ from: at.get(h.chunkId)!, score: h.score, ...(h.relevance === undefined ? {} : { relevance: h.relevance }) })),
    });
  }
  return ranked;
}
