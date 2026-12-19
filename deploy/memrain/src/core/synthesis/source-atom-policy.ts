/**
 * Which documents the extract_atoms phase may send to a model, beyond the
 * per-document rules (code, quarantine, synthesized pages, model-read opt-out).
 *
 *   - A source can opt out: `sources.extract_atoms = false` (migration 231,
 *     `memrain sources extract-atoms <id> off`) keeps every document of that
 *     source out of discovery, so nothing of it is read or sent. Its documents
 *     stay synced, indexed and searchable. Documents no source owns are kept.
 *   - A cutoff: MEMRAIN_ATOMS_SINCE (an ISO date or timestamp) keeps only
 *     documents dated from then on (their effective date, else the ingest
 *     time), so turning the phase on does not walk the whole retained corpus.
 *     A value that does not parse stops the phase instead of opening the
 *     backlog.
 */
import type { Engine } from "../engine/interface.ts";

/** Documents (alias `d`) of a source that has not turned atom extraction off. */
export function sourceAllowsAtomsSql(alias: string): string {
  return `NOT EXISTS (SELECT 1 FROM sources xs WHERE xs.id = ${alias}.source_id AND xs.extract_atoms = false)`;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * The cutoff as an ISO timestamp, null when unset, or an `error` naming the
 * bad value. Only a value that round-trips through Date reaches SQL.
 */
export function atomsSince(
  raw: string | undefined = process.env["MEMRAIN_ATOMS_SINCE"],
): { since: string | null } | { error: string } {
  const v = (raw ?? "").trim();
  if (v === "") return { since: null };
  const t = Date.parse(v);
  // A calendar date that does not exist (2026-02-31) parses to another day: refuse it.
  const [y, mo, d] = v.slice(0, 10).split("-").map(Number);
  const day = new Date(Date.UTC(y!, mo! - 1, d!));
  const real = day.getUTCFullYear() === y && day.getUTCMonth() === mo! - 1 && day.getUTCDate() === d;
  if (!ISO_DATE.test(v) || !Number.isFinite(t) || !real) {
    return { error: `MEMRAIN_ATOMS_SINCE=${JSON.stringify(v.slice(0, 40))} is not an ISO date or timestamp; extract_atoms did not run` };
  }
  return { since: new Date(t).toISOString() };
}

/** Documents (alias `d`) dated at or after `since` (an ISO string from atomsSince). */
export function atomsSinceSql(alias: string, since: string | null): string {
  return since === null ? "true" : `COALESCE(${alias}.effective_date, ${alias}.ingested_at) >= '${since}'::timestamptz`;
}

/** `memrain sources extract-atoms <id> on|off`: set the flag; throws on an unknown source. */
export async function setSourceExtractAtoms(
  engine: Pick<Engine, "query">,
  id: string,
  on: boolean,
): Promise<{ source_id: string; extract_atoms: boolean; documents: number }> {
  const r = await engine.query<{ id: string; extract_atoms: boolean }>(
    `UPDATE sources SET extract_atoms = $2 WHERE id = $1 RETURNING id, extract_atoms`,
    [id, on],
  );
  if (!r.rows[0]) throw new Error(`unknown source "${id}"`);
  return { source_id: id, extract_atoms: r.rows[0].extract_atoms === true, documents: await sourceDocumentCount(engine, id) };
}

/** The flag and how many live documents it covers. */
export async function readSourceExtractAtoms(
  engine: Pick<Engine, "query">,
  id: string,
): Promise<{ source_id: string; extract_atoms: boolean; documents: number }> {
  const r = await engine.query<{ extract_atoms: boolean }>(`SELECT extract_atoms FROM sources WHERE id = $1`, [id]);
  if (!r.rows[0]) throw new Error(`unknown source "${id}"`);
  return { source_id: id, extract_atoms: r.rows[0].extract_atoms === true, documents: await sourceDocumentCount(engine, id) };
}

async function sourceDocumentCount(engine: Pick<Engine, "query">, id: string): Promise<number> {
  const r = await engine.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM documents WHERE source_id = $1 AND deleted_at IS NULL`, [id],
  );
  return Number(r.rows[0]?.n ?? 0);
}
