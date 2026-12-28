/**
 * accent-refold phase: gives the chunks stored before migration 265 the keyword
 * vector a new chunk gets, so a name typed without its accents finds them too.
 *
 * A one-time walk over the table by id. Each run goes on where the last one
 * stopped, in short transactions with a pause between them, and ends at a cap:
 * a large brain on a small database takes days, not one long night. Once the
 * walk is through, a run costs one read of its config row. Only the vector
 * changes: nothing is embedded again, no text and no date moves.
 */
import { setTimeout as sleep } from "node:timers/promises";
import type { Engine } from "../engine/interface.ts";
import { currentPhaseSignal, phaseFenceCheck } from "./phase-context.ts";

/** `done`, or `after ` and the last chunk id looked at. */
export const ACCENT_REFOLD_KEY = "search.accent_refold";
const DONE = "done";
const AFTER = "after ";

const BATCH = 200;
const MAX_CHANGED = 5_000;
/** Rows without an accent are only read, but a table read whole in one run is work as well. */
const MAX_LOOKED = 25_000;
const PAUSE_MS = 500;
/** Lock timeout and deadlock: a writer has one of the rows. The next run takes the batch again. */
const BUSY_CODES: ReadonlySet<string> = new Set(["55P03", "40P01"]);

export interface AccentRefoldResult {
  /** Every chunk stored before 265 has been looked at. */
  done: boolean;
  looked: number;
  changed: number;
}

export async function accentRefoldPhase(
  engine: Engine,
  opts: { batch?: number; maxChanged?: number; maxLooked?: number; pauseMs?: number } = {},
): Promise<AccentRefoldResult> {
  const batch = opts.batch ?? BATCH;
  const out: AccentRefoldResult = { done: false, looked: 0, changed: 0 };
  const place = (await engine.query<{ value: string }>(`SELECT value FROM config WHERE key = $1`, [ACCENT_REFOLD_KEY])).rows[0]?.value;
  if (place === DONE) return { ...out, done: true };
  let after = place?.startsWith(AFTER) ? place.slice(AFTER.length) : "";
  for (;;) {
    await phaseFenceCheck();
    let step: { looked: number; changed: number; last: string | null };
    try {
      step = await refoldBatch(engine, after, batch);
    } catch (e) {
      if (BUSY_CODES.has(String((e as { code?: unknown })?.code))) return out;
      throw e;
    }
    out.looked += step.looked;
    out.changed += step.changed;
    if (step.looked < batch) return { ...out, done: true };
    after = step.last!;
    if (out.changed + batch > (opts.maxChanged ?? MAX_CHANGED) || out.looked >= (opts.maxLooked ?? MAX_LOOKED)) return out;
    // An abort ends the pause; the fence check above then ends the phase.
    await sleep(opts.pauseMs ?? PAUSE_MS, undefined, { signal: currentPhaseSignal() }).catch(() => {});
  }
}

/** The next `batch` chunks after `after`, and the place they leave the walk at, in one transaction. */
async function refoldBatch(engine: Engine, after: string, batch: number): Promise<{ looked: number; changed: number; last: string | null }> {
  return engine.transaction(async (tx) => {
    await tx.query(`SET LOCAL lock_timeout = '2s'`);
    // The new vector is built from the row being written, not from the one first read: a writer may have been faster.
    const vector = "memrain_chunk_search_vector(c.symbol_name, c.parent_symbol_path, c.doc_comment, c.content)";
    const step = (await tx.query<{ looked: number; changed: number; last: string | null }>(
      // scope: operator-only maintenance over every stored chunk; ids and counts only
      `WITH next AS MATERIALIZED (SELECT id FROM chunks WHERE id > $1 ORDER BY id LIMIT $2::int),
            changed AS (
              UPDATE chunks c SET search_vector = ${vector} FROM next n
               WHERE c.id = n.id
                 AND concat_ws(' ', c.symbol_name, array_to_string(c.parent_symbol_path, ' '), c.doc_comment, c.content) ~ '[\\u00c0-\\u024f\\u0300-\\u036f\\u1e00-\\u1eff]'
                 AND c.search_vector IS DISTINCT FROM ${vector}
              RETURNING 1)
       SELECT (SELECT count(*)::int FROM next) AS looked, (SELECT count(*)::int FROM changed) AS changed,
              (SELECT id FROM next ORDER BY id DESC LIMIT 1) AS last`,
      [after, batch])).rows[0]!;
    await tx.query(
      `INSERT INTO config (key, value, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
      [ACCENT_REFOLD_KEY, step.looked < batch ? DONE : AFTER + step.last!]);
    return step;
  });
}
