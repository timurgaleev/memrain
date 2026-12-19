/**
 * Retrieval receipts for scoped worker tokens: one row per lookup a worker
 * token made (retrieval_receipts, migration 242), naming the tool and the
 * page slugs it returned, never the query text or page text. The owner reads
 * them with `memrain auth receipts <name>` to see what a worker saw.
 *
 * A worker token is a personal access token on the `lookup` tool surface
 * (search, query, page_get, get_chunks), read-only, bound to its sources and
 * expiring (`memrain auth worker`). Receipts are kept RECEIPT_RETENTION_DAYS.
 */
import type { Engine } from "./engine/interface.ts";

export const RECEIPT_MAX_SLUGS = 50;
export const RECEIPT_RETENTION_DAYS = 90;

/** Fields that name the page or document a result came from (search hits carry `sourcePath`, chunks `source_path`). */
const PAGE_KEYS = ["slug", "sourcePath", "source_path", "page_slug"] as const;

/** Page slugs or source paths in a tool result, up to three levels deep, first RECEIPT_MAX_SLUGS. */
export function slugsInResult(value: unknown): string[] {
  const out = new Set<string>();
  const walk = (v: unknown, depth: number) => {
    if (out.size >= RECEIPT_MAX_SLUGS || depth > 3 || v === null || typeof v !== "object") return;
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
    const o = v as Record<string, unknown>;
    for (const k of PAGE_KEYS) {
      const id = o[k];
      if (typeof id === "string" && id.length > 0 && id.length <= 300) out.add(id);
    }
    for (const [k, x] of Object.entries(o)) if (!(PAGE_KEYS as readonly string[]).includes(k)) walk(x, depth + 1);
  };
  walk(value, 0);
  return [...out].slice(0, RECEIPT_MAX_SLUGS);
}

export async function recordReceipt(
  engine: Engine,
  r: { principal: string; tokenName: string | null; tool: string; sourceIds: string[] | undefined; slugs: string[]; ok: boolean },
): Promise<void> {
  await engine.query(
    `INSERT INTO retrieval_receipts (principal, token_name, tool, source_ids, slugs, result_count, ok)
     VALUES ($1, $2, $3, $4::text[], $5::text[], $6, $7)`,
    [r.principal.slice(0, 200), r.tokenName?.slice(0, 200) ?? null, r.tool, r.sourceIds ?? null, r.slugs, r.slugs.length, r.ok],
  );
  // Retention, without a timer: about one write in a hundred trims old rows.
  if (Math.random() < 0.01) {
    await engine.query(`DELETE FROM retrieval_receipts WHERE at < now() - make_interval(days => $1)`, [RECEIPT_RETENTION_DAYS]);
  }
}

export async function readReceipts(
  engine: Engine,
  opts: { principal?: string; since: Date; limit: number },
): Promise<Array<{ at: string; principal: string; token_name: string | null; tool: string; ok: boolean; result_count: number; slugs: string[] }>> {
  const params: unknown[] = [opts.since.toISOString()];
  let where = "at >= $1::timestamptz";
  if (opts.principal) { params.push(opts.principal); where += ` AND principal = $${params.length}`; }
  params.push(opts.limit);
  const r = await engine.query<{ at: string; principal: string; token_name: string | null; tool: string; ok: boolean; result_count: number; slugs: string[] }>(
    `SELECT at::text AS at, principal, token_name, tool, ok, result_count, slugs FROM retrieval_receipts
      WHERE ${where} ORDER BY at DESC, id DESC LIMIT $${params.length}`, params);
  return r.rows;
}
