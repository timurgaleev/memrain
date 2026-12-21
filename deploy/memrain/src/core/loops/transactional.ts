/**
 * Automated and transactional mail: shop, delivery, bank, utility and support
 * notices. Their "we will deliver on Monday" or "the password follows by SMS"
 * is no promise anyone owes the owner personally, and they put no decision to
 * the owner, so the loops extractor (extract.ts) opens no commitment_owed_to_me
 * and no decision_pending from such a thread. A promise the owner made in one
 * still counts.
 *
 * A thread is automated when every message someone else sent is machine mail
 * (a no-reply sender, an auto-reply, a calendar notice), declares itself bulk
 * by its headers (List-Unsubscribe, List-Id, Precedence: bulk|list|junk, a
 * no-reply Reply-To) or sits in a bulk category, all as the thread's loop
 * signals record them (signals.ts); or when the provider filed it under an
 * automated category (Gmail's Updates, Promotions, Social or Forums label).
 * A thread with no message from anyone else is not automated.
 *
 * `cleanupTransactional` closes the loops of those types the extractor opened
 * from such threads before this rule: dropped, closed_by `transactional`,
 * listed under What Memrain set aside and reopenable there. A loop the owner
 * brought back (kept_at) is never closed again by it.
 *
 * Deterministic and free: no model, no network.
 */
import type { Engine } from "../engine/interface.ts";

export const TRANSACTIONAL_REASON = "automated or transactional mail";
/** Provider labels (lowercased, as connectors/render.ts stores them) that file a thread as automated. */
export const AUTOMATED_LABELS: ReadonlySet<string> = new Set(["category_updates", "category_promotions", "category_social", "category_forums"]);
/** Loop types automated mail opens none of. */
export const TRANSACTIONAL_LOOP_TYPES = ["commitment_owed_to_me", "decision_pending"] as const;
const EXAMPLES_PER_TYPE = 3;

type Sig = { mine?: unknown; machine?: unknown; bulk?: unknown; category?: unknown };

/** `signals`: the thread's loop signals (loop_threads.signals); `labels`: the page's compiled_truth labels. */
export function isTransactionalThread(signals: unknown, labels: unknown): boolean {
  const raw = (typeof signals === "string" ? safeParse(signals) : signals) as { messages?: unknown } | null;
  const messages = Array.isArray(raw?.messages) ? (raw.messages as Sig[]) : [];
  const others = messages.filter((m) => m?.mine !== true);
  if (others.length === 0) return false;
  const lab = typeof labels === "string" ? safeParse(labels) : labels;
  if (Array.isArray(lab) && lab.some((l) => typeof l === "string" && AUTOMATED_LABELS.has(l.toLowerCase()))) return true;
  return others.every((m) => m.machine === true || m.bulk === true || m.category === true);
}

/** The owner sent at least one message of the thread, by its signals. */
export function ownerWroteIn(signals: unknown): boolean {
  const raw = (typeof signals === "string" ? safeParse(signals) : signals) as { messages?: unknown } | null;
  return Array.isArray(raw?.messages) && (raw.messages as Sig[]).some((m) => m?.mine === true);
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return null;
  }
}

export interface TransactionalExample { id: number; source_id: string; summary: string; page_slug: string | null }
export interface TransactionalCleanup {
  /** Loops closed, or on a dry run the loops that would be. */
  closed: number;
  byType: Array<{ loop_type: string; count: number; examples: TransactionalExample[] }>;
}

/**
 * Close the open read-out commitment_owed_to_me and decision_pending loops of
 * automated mail threads, in one source or every source. A dry run writes
 * nothing and reports the same counts.
 */
export async function cleanupTransactional(engine: Engine, opts: { sourceId?: string; dryRun?: boolean } = {}): Promise<TransactionalCleanup> {
  const params: unknown[] = [[...TRANSACTIONAL_LOOP_TYPES]];
  if (opts.sourceId !== undefined) params.push(opts.sourceId);
  // scope: operator-only the local CLI cleans every source, or the one it names
  const rows = (await engine.query<{ id: number; source_id: string; loop_type: string; summary: string; page_slug: string | null; signals: unknown; labels: unknown }>(
    `SELECT l.id, l.source_id, l.loop_type, l.summary, l.page_slug, t.signals, p.compiled_truth->'labels' AS labels
       FROM open_loops l
       JOIN loop_threads t ON t.page_slug = l.page_slug AND t.source_id = l.source_id AND t.kind = 'mail'
       JOIN pages p ON p.slug = l.page_slug AND p.source_id = l.source_id
      WHERE l.status = 'open' AND l.detector = 'llm_extract' AND l.kind = 'mail' AND l.loop_type = ANY($1::text[])
        AND l.kept_at IS NULL
        ${opts.sourceId !== undefined ? "AND l.source_id = $2" : ""}
      ORDER BY l.loop_type, l.last_activity_at DESC, l.id`,
    params,
  )).rows.filter((r) => isTransactionalThread(r.signals, r.labels));
  const byType: TransactionalCleanup["byType"] = [];
  for (const r of rows) {
    let g = byType.find((x) => x.loop_type === r.loop_type);
    if (!g) byType.push(g = { loop_type: r.loop_type, count: 0, examples: [] });
    g.count++;
    if (g.examples.length < EXAMPLES_PER_TYPE) g.examples.push({ id: Number(r.id), source_id: r.source_id, summary: r.summary, page_slug: r.page_slug });
  }
  if (opts.dryRun || rows.length === 0) return { closed: rows.length, byType };
  const closed = await engine.query<{ id: number }>(
    // The guards again: a Bring back between the read and this write wins.
    `UPDATE open_loops SET status = 'dropped', closed_at = NOW(), closed_by = 'transactional', reply_check_reason = $2, updated_at = NOW()
      WHERE id = ANY($1::bigint[]) AND ${OPEN_TRANSACTIONAL_SQL} RETURNING id`,
    [rows.map((r) => Number(r.id)), TRANSACTIONAL_REASON, [...TRANSACTIONAL_LOOP_TYPES]],
  );
  return { closed: closed.rows.length, byType };
}

/** SQL: an open read-out mail loop of a type automated mail opens none of ($3), not brought back by the owner. */
const OPEN_TRANSACTIONAL_SQL = `status = 'open' AND detector = 'llm_extract' AND kind = 'mail' AND loop_type = ANY($3::text[]) AND kept_at IS NULL`;

/**
 * A thread seen as automated now (a label it gained, a newer message): close
 * the promises to the owner and decisions read out of it earlier, as the
 * cleanup does. Returns how many closed.
 */
export async function closeTransactionalOnThread(engine: Engine, sourceId: string, threadRef: string): Promise<number> {
  const r = await engine.query<{ id: number }>(
    `UPDATE open_loops SET status = 'dropped', closed_at = NOW(), closed_by = 'transactional', reply_check_reason = $2, updated_at = NOW()
      WHERE source_id = $1 AND thread_ref = $4 AND ${OPEN_TRANSACTIONAL_SQL} RETURNING id`,
    [sourceId, TRANSACTIONAL_REASON, [...TRANSACTIONAL_LOOP_TYPES], threadRef],
  );
  return r.rows.length;
}
