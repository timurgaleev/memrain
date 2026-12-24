/**
 * The vectors of recent search queries, in this process. A ranking goes stale
 * with every write (query-cache.ts), the vector of a text does not: a question
 * asked again after a write is ranked afresh without paying for its embedding
 * a second time.
 *
 * The key is a hash of the exact input, the model and the width; neither the
 * text nor who asked is kept. shortcut: per process, so a restart or a second
 * server embeds once more; move it to a table when that cost shows.
 */
import { createHash } from "node:crypto";
import { embeddingSignature } from "../embedding.ts";

export const QUERY_VECTOR_MS = 60 * 60_000;
/** About 4 MB of vectors at 1024 dimensions. */
export const QUERY_VECTOR_MAX = 500;

const vectors = new Map<string, { vector: number[]; at: number }>();

/** The stored vector of `text` under `model`, else the one `embed` returns, stored. A failed embed is not. */
export async function cachedQueryVector(model: string, text: string, embed: () => Promise<number[]>): Promise<number[]> {
  const key = createHash("sha256").update(JSON.stringify([embeddingSignature(model), text])).digest("hex");
  const hit = vectors.get(key);
  if (hit && Date.now() - hit.at < QUERY_VECTOR_MS) return hit.vector;
  const vector = await embed();
  vectors.delete(key);
  if (vectors.size >= QUERY_VECTOR_MAX) vectors.delete(vectors.keys().next().value!);
  vectors.set(key, { vector, at: Date.now() });
  return vector;
}
