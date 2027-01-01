/**
 * `memrain pages versions prune`: the owner removes saved page versions
 * (`page_versions`) that are no longer wanted, so history that jobs rewrite
 * stops growing without bound. Never automatic, never in the cycle, no MCP
 * tool: a trusted local command only.
 *
 * Preview, then apply. The preview lists, per page, the versions a keep rule
 * would remove (the newest `keep` of each page stay, and with `before` only
 * versions written before it go) with their bytes, and a plan hash over them.
 * The apply plans again in one transaction, refuses unless the hash matches,
 * locks the rows, writes every one of them in full to a new 0600 JSONL export
 * ending in a sha256 line, fsyncs it, reads it back line by line and checks it, and only
 * then deletes them and records the prune (migration 238), with the content
 * hash of each, so a later purge of the page still tombstones that content.
 * The plan hash covers every row's full content, and the locked rows must
 * still match it. The export is the undo: `restore` puts the rows back
 * exactly, except a version whose page is gone or was replaced, whose content
 * a purge tombstoned, or that the write path's secret guard would change.
 * A database snapshot is extra. Only an export this database's own prune
 * recorded (its sha256 in page_version_prunes) restores. One apply removes at
 * most PRUNE_LIMITS rows and bytes (all held in memory and locked in one
 * transaction); a larger plan is refused, in the preview too, and the owner
 * narrows it with --keep / --before. Each pruned version's write time is kept,
 * so `page_get known_as_of` refuses a time whose version is gone.
 *
 * Kept whatever the rule says, because other code reads them:
 *   - the newest version of every page (its current state);
 *   - the newest version of each writer of a page (written_by, principal and
 *     source): the trust tier, owner-authored and folder-rule tests (a model
 *     version newer than the page's recorded inputs keeps it closed) ask who
 *     ever wrote a page and when they last did, and keep the same answer. Also the newest one with a text of its own,
 *     when an import since then only carried somebody's text along (core/own-text.ts);
 *   - what tells who wrote a facts or takes row (core/fence-guard.ts): on a page
 *     written anew on a deleted name, the deletion and the version after it; and
 *     the newest version with a facts table and with a takes table, whose rows
 *     stay live when a later body has none. At most four versions a page;
 *   - the text the last file import stored, unless it said that this was the whole file (core/cut-text.ts): what somebody
 *     wrote on the page since is told by it;
 *   - the version marked by the capture sent last (core/capture-order.ts): one sent before it must not write any more;
 *   - every version of a page a capture waits or runs for: it steps over newer versions only when it sees who made each.
 *     The job queue ends such a wait (MEMRAIN_JOB_WAITING_TTL_HOURS), the other pages are pruned meanwhile, and
 *     `left_out` says how many pages this concerns;
 *   - every version of an atom page (its lineage is read from them) and of a
 *     soft-deleted page (restoring the page needs them);
 *   - a member's version in a meeting source, which no insert may write back.
 */
import { createHash } from "node:crypto";
import { closeSync, createReadStream, fsyncSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, resolve } from "node:path";
import { captureAddress } from "./capture-order.ts";
import type { Engine } from "./engine/interface.ts";
import { importedTextSql } from "./cut-text.ts";
import { hasTableSql, PAGE_STARTS } from "./fence-guard.ts";
import { TEXT_CARRIED } from "./own-text.ts";
import { INGEST_CAPTURE_JOB_KIND } from "./jobs/kinds.ts";
import { keyMarkers } from "./secret-marker-key.ts";
import { guardSecrets, guardSecretsDeep, type SecretFinding } from "./secret-scan.ts";

const EXPORT_KIND = "memrain-page-versions-export";
const SAMPLE_PAGES = 20;
/** The most one apply removes. Exported so a test can lower it; never changed at run time. */
export const PRUNE_LIMITS = { rows: 50_000, bytes: 256 * 1024 * 1024 };

export interface VersionPruneRule {
  /** Keep this many newest versions of each page (at least 1). */
  keep?: number;
  /** Only versions written before this ISO time. */
  before?: string;
}

export interface VersionPrunePage {
  slug: string;
  versions: number;
  bytes: number;
}

/** Pages the rule would touch, left out because captures wait or run for them. */
export interface VersionPruneLeftOut {
  pages: number;
  jobs: number;
  oldest_job: string;
  oldest_at: string;
  /** The commands that show these jobs (the newest 500), the oldest one, and end one. */
  list: string;
  show: string;
  cancel: string;
}

export interface VersionPrunePlan {
  plan_hash: string;
  rule: { keep: number | null; before: string | null };
  totals: { pages: number; versions: number; bytes: number };
  /** The pages with the most bytes to remove, largest first. */
  pages: VersionPrunePage[];
  left_out: VersionPruneLeftOut | null;
  rows: Array<{ slug: string; version_n: number; hash_new: string; written_at: string; row_md5: string; bytes: number }>;
}

export class VersionPruneError extends Error {
  constructor(public readonly code: "invalid_rule" | "export_required" | "plan_changed" | "export_failed" | "invalid_export" | "too_large", message: string) {
    super(message);
    this.name = "VersionPruneError";
  }
}

function checkRule(rule: VersionPruneRule): { keep: number | null; before: string | null } {
  const keep = rule.keep ?? null;
  const before = rule.before ?? null;
  if (keep === null && before === null) throw new VersionPruneError("invalid_rule", "name a keep rule: --keep N and/or --before DATE");
  if (keep !== null && (!Number.isSafeInteger(keep) || keep < 1)) throw new VersionPruneError("invalid_rule", "--keep must be a whole number of at least 1");
  if (before !== null && Number.isNaN(new Date(before).getTime())) throw new VersionPruneError("invalid_rule", "--before must be an ISO date or time");
  return { keep, before };
}

/** What a prune under `rule` would delete; changes nothing. */
export async function planVersionPrune(engine: Engine, rule: VersionPruneRule): Promise<VersionPrunePlan> {
  const checked = checkRule(rule);
  const found = await engine.query<{ slug: string; version_n: number; hash_new: string; written_at: string; row_md5: string; bytes: string | number; export_bytes: string | number }>(
    // scope: operator-only the owner's prune preview counts versions over the whole brain
    `WITH starts AS (${PAGE_STARTS} GROUP BY d.slug), v AS (
       SELECT v.slug, v.version_n, v.hash_new, v.source_id, v.written_at, v.written_by_principal, md5(j.text) AS row_md5,
              octet_length(v.body_snapshot) + octet_length(v.compiled_truth_snapshot::text) AS bytes, octet_length(j.text) AS export_bytes,
              row_number() OVER (PARTITION BY v.slug ORDER BY v.version_n DESC) AS rk,
              row_number() OVER (PARTITION BY v.slug, v.written_by, v.written_by_principal, v.source_id, v.compiled_truth_snapshot ? '${TEXT_CARRIED}' ORDER BY v.version_n DESC) AS writer_rk,
              COALESCE(v.version_n IN (st.n, st.n + 1), FALSE)
                OR (${hasTableSql("facts", "v.body_snapshot")}
                    AND row_number() OVER (PARTITION BY v.slug, ${hasTableSql("facts", "v.body_snapshot")} ORDER BY v.version_n DESC) = 1)
                OR (${hasTableSql("takes", "v.body_snapshot")}
                    AND row_number() OVER (PARTITION BY v.slug, ${hasTableSql("takes", "v.body_snapshot")} ORDER BY v.version_n DESC) = 1)
                OR (${importedTextSql("v")} AND v.compiled_truth_snapshot->>'truncated' IS DISTINCT FROM 'false'
                    AND row_number() OVER (PARTITION BY v.slug, ${importedTextSql("v")} ORDER BY v.version_n DESC) = 1)
                OR (v.capture_accepted_at IS NOT NULL
                    AND row_number() OVER (PARTITION BY v.slug ORDER BY v.capture_accepted_at DESC NULLS LAST, v.capture_id COLLATE "C" DESC, v.version_n DESC) = 1) AS row_proof
         FROM page_versions v JOIN pages p ON p.slug = v.slug LEFT JOIN starts st ON st.slug = v.slug CROSS JOIN LATERAL (SELECT to_jsonb(v)::text AS text) j
        WHERE p.deleted_at IS NULL AND p.type <> 'atom')
     SELECT slug, version_n, hash_new, written_at::text AS written_at, row_md5, bytes, export_bytes FROM v
      WHERE rk > COALESCE($1::int, 1) AND writer_rk > 1 AND NOT row_proof
        AND ($2::timestamptz IS NULL OR written_at < $2::timestamptz)
        AND NOT (COALESCE(written_by_principal, 'operator') <> 'operator'
                 AND EXISTS (SELECT 1 FROM meeting_participant_sources ps WHERE ps.source_id = v.source_id))
      ORDER BY slug COLLATE "C", version_n`,
    [checked.keep, checked.before],
  );
  // Read after the versions: a capture accepted since then steps over none of those found.
  const waiting = (await engine.query<{ id: string; payload: Record<string, unknown>; at: string }>(
    `SELECT id, payload #- '{event,content}' AS payload, COALESCE((progress->>'accepted_at')::timestamptz, created_at)::text AS at
       FROM jobs WHERE kind = '${INGEST_CAPTURE_JOB_KIND}' AND status IN ('pending', 'running')
      ORDER BY COALESCE((progress->>'accepted_at')::timestamptz, created_at), id`,
  )).rows.flatMap((j) => {
    try {
      return [{ id: j.id, at: j.at, slug: captureAddress(j.payload) }];
    } catch {
      return []; // A payload the worker refuses too: it will write no page.
    }
  });
  const waitedFor = new Set(waiting.map((w) => w.slug));
  const rows = found.rows.filter((r) => !waitedFor.has(r.slug));
  const leftOut = new Set(found.rows.filter((r) => waitedFor.has(r.slug)).map((r) => r.slug));
  const keeping = waiting.filter((w) => leftOut.has(w.slug));
  const planned = rows.map((r) => ({ slug: r.slug, version_n: Number(r.version_n), hash_new: r.hash_new, written_at: r.written_at, row_md5: r.row_md5, bytes: Number(r.bytes) }));
  const bytes = planned.reduce((n, r) => n + r.bytes, 0);
  // The ceiling counts each version as the export writes it: every column, JSON-escaped.
  const exportBytes = rows.reduce((n, r) => n + Number(r.export_bytes), 0);
  if (planned.length > PRUNE_LIMITS.rows || exportBytes > PRUNE_LIMITS.bytes) {
    throw new VersionPruneError("too_large", `the rule would remove ${planned.length} versions (${exportBytes} bytes exported); one prune removes at most `
      + `${PRUNE_LIMITS.rows} versions and ${PRUNE_LIMITS.bytes} bytes. Narrow it with a larger --keep or an earlier --before and prune in steps`);
  }
  const byPage = new Map<string, VersionPrunePage>();
  for (const r of planned) {
    const page = byPage.get(r.slug) ?? { slug: r.slug, versions: 0, bytes: 0 };
    page.versions++;
    page.bytes += r.bytes;
    byPage.set(r.slug, page);
  }
  // Every column of every row: a version rewritten since the preview (a scrub, a re-stamp) changes the hash.
  const hash = createHash("sha256").update(JSON.stringify([checked, planned.map((r) => [r.slug, r.version_n, r.row_md5])]));
  return {
    plan_hash: hash.digest("hex").slice(0, 16),
    rule: checked,
    totals: { pages: byPage.size, versions: planned.length, bytes },
    pages: [...byPage.values()].sort((a, b) => b.bytes - a.bytes || (a.slug < b.slug ? -1 : 1)).slice(0, SAMPLE_PAGES),
    left_out: keeping.length === 0 ? null : {
      pages: leftOut.size, jobs: keeping.length, oldest_job: keeping[0]!.id, oldest_at: keeping[0]!.at,
      list: `memrain jobs list --kind ${INGEST_CAPTURE_JOB_KIND} --status pending,running --limit 500`,
      show: `memrain jobs show ${keeping[0]!.id}`, cancel: "memrain jobs cancel <id>",
    },
    rows: planned,
  };
}

/**
 * Whether a pruned version of `slug` was written by `until` and after the
 * version `after` (later in time, or in the same instant with a higher
 * number); `after` null means any pruned version written by `until`.
 */
export async function prunedVersionWithin(
  engine: Pick<Engine, "query">, slug: string, after: { written_at: string; version_n: number } | null, until: string,
): Promise<boolean> {
  const r = await engine.query(
    // scope: operator-only page_get known_as_of asks it only for a caller nothing restricts
    `SELECT 1 FROM page_version_pruned_hashes WHERE slug = $1 AND written_at <= $4::timestamptz
        AND ($2::timestamptz IS NULL OR (written_at, version_n) > ($2::timestamptz, $3::int)) LIMIT 1`,
    [slug, after?.written_at ?? null, after?.version_n ?? null, until],
  );
  return r.rows.length > 0;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Write the lines to a new file only the owner can read, one by one, and make it durable before returning. */
function writeDurable(path: string, lines: Iterable<string>): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    for (const line of lines) writeSync(fd, line);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  // The directory entry too: a filesystem that cannot sync it fails the apply.
  const dir = openSync(dirname(resolve(path)), "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

/** Read the export back line by line, never whole: every line as written, its size, and a checksum that matches. */
async function verifyExport(path: string, expected: Iterator<string>, checksum: string, bytes: number): Promise<void> {
  if (statSync(path).size !== bytes) throw new Error("the export read back has another size");
  const digest = createHash("sha256");
  let pending: string | null = null;
  for await (const line of createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity })) {
    if (pending !== null) {
      const want = expected.next();
      if (want.done || want.value !== pending) throw new Error("the export read back differs");
      digest.update(`${pending}\n`);
    }
    pending = line;
  }
  const last = pending === null ? null : (JSON.parse(pending) as { sha256?: unknown }).sha256;
  if (!expected.next().done || last !== checksum || digest.digest("hex") !== checksum) throw new Error("the export read back differs");
}

interface VersionExport {
  header: { kind: string; version: number; plan_hash: string; exported_at: string; rows: number };
  rows: Array<Record<string, unknown>>;
  lines: string[];
  sha256: string;
}

/** Parse and verify an export: its kind, its row count and its closing checksum. */
export function readVersionExport(path: string): VersionExport {
  const text = readFileSync(path, "utf8");
  const lines = text.split("\n");
  if (lines.pop() !== "" || lines.length < 2) throw new VersionPruneError("invalid_export", `${path} is not a complete page versions export`);
  const last = lines.pop()!;
  const body = lines.map((l) => `${l}\n`).join("");
  let checksum: unknown;
  let header: VersionExport["header"];
  try {
    checksum = (JSON.parse(last) as { sha256?: unknown }).sha256;
    header = JSON.parse(lines[0]!) as VersionExport["header"];
  } catch {
    throw new VersionPruneError("invalid_export", `${path} is not a page versions export`);
  }
  if (checksum !== sha256(body)) throw new VersionPruneError("invalid_export", `${path} fails its checksum; it was cut short or changed`);
  if (header.kind !== EXPORT_KIND || header.version !== 1 || header.rows !== lines.length - 1) {
    throw new VersionPruneError("invalid_export", `${path} is not a page versions export this version can read`);
  }
  const rowLines = lines.slice(1);
  return { header, rows: rowLines.map((l) => JSON.parse(l) as Record<string, unknown>), lines: rowLines, sha256: checksum as string };
}

export interface VersionPruneApply extends Omit<VersionPrunePlan, "rows"> {
  deleted: number;
  export_path: string;
  export_sha256: string;
}

/**
 * Apply the previewed plan: refused unless it still hashes to `expect`, and
 * without an export path. Every version is in the verified export before any
 * is deleted; a failure anywhere deletes nothing.
 */
export async function applyVersionPrune(
  engine: Engine,
  opts: VersionPruneRule & { expect: string; exportPath?: string },
): Promise<VersionPruneApply> {
  if (opts.exportPath === undefined || opts.exportPath === "") {
    throw new VersionPruneError("export_required", "--apply needs --export FILE: the versions are written there first, and that file is the undo");
  }
  const exportPath = resolve(opts.exportPath);
  return engine.transaction(async (tx) => {
    // The rows stay locked while the export file is written and read back, which a slow disk draws out.
    await tx.query("SET LOCAL idle_in_transaction_session_timeout = '10min'");
    const plan = await planVersionPrune(tx, opts);
    if (plan.plan_hash !== opts.expect) {
      throw new VersionPruneError("plan_changed", `the plan is ${plan.plan_hash}, not ${opts.expect}; run the preview again and review it`);
    }
    const slugs = plan.rows.map((r) => r.slug);
    const numbers = plan.rows.map((r) => r.version_n);
    const locked = await tx.query<{ row: Record<string, unknown>; row_md5: string }>(
      // scope: operator-only the rows of the owner's approved prune plan, read in full for the export
      `SELECT to_jsonb(v) AS row, md5(to_jsonb(v)::text) AS row_md5 FROM page_versions v
         JOIN unnest($1::text[], $2::int[]) AS d(slug, version_n) ON v.slug = d.slug AND v.version_n = d.version_n
        ORDER BY v.slug COLLATE "C", v.version_n FOR UPDATE OF v`,
      [slugs, numbers],
    );
    if (locked.rows.length !== plan.rows.length || locked.rows.some((r, i) => r.row_md5 !== plan.rows[i]!.row_md5)) {
      throw new VersionPruneError("plan_changed", "versions changed while the prune started; run the preview again");
    }
    const header = { kind: EXPORT_KIND, version: 1, plan_hash: plan.plan_hash, exported_at: new Date().toISOString(), rows: locked.rows.length };
    // Each line is built when it is written and again when it is checked: never all of them at once.
    const lines = function* (): Generator<string> {
      yield JSON.stringify(header);
      for (const r of locked.rows) yield JSON.stringify(r.row);
    };
    let checksum = "";
    let bytes = 0;
    const out = function* (): Generator<string> {
      const digest = createHash("sha256");
      for (const l of lines()) {
        digest.update(`${l}\n`);
        bytes += Buffer.byteLength(`${l}\n`);
        yield `${l}\n`;
      }
      checksum = digest.digest("hex");
      const last = `${JSON.stringify({ sha256: checksum })}\n`;
      bytes += Buffer.byteLength(last);
      yield last;
    };
    try {
      writeDurable(exportPath, out());
      await verifyExport(exportPath, lines(), checksum, bytes);
    } catch (e) {
      throw new VersionPruneError("export_failed", `the export ${exportPath} could not be written and verified (${(e as Error).message}); nothing was deleted`);
    }
    const deleted = await tx.query(
      `DELETE FROM page_versions v USING unnest($1::text[], $2::int[]) AS d(slug, version_n)
        WHERE v.slug = d.slug AND v.version_n = d.version_n RETURNING v.slug`,
      [slugs, numbers],
    );
    if (deleted.rows.length !== plan.rows.length) throw new VersionPruneError("plan_changed", "versions changed during the prune; nothing was deleted");
    const prune = await tx.query<{ id: string }>(
      `INSERT INTO page_version_prunes (pages, versions, bytes, plan_hash, export_file, export_sha256)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id::text AS id`,
      [plan.totals.pages, plan.totals.versions, plan.totals.bytes, plan.plan_hash, exportPath, checksum],
    );
    await tx.query(
      `INSERT INTO page_version_pruned_hashes (slug, content_hash, written_at, version_n, prune_id)
       SELECT slug, hash_new, written_at::timestamptz, version_n, $5::bigint
         FROM unnest($1::text[], $2::text[], $3::text[], $4::int[]) AS h(slug, hash_new, written_at, version_n)
       ON CONFLICT (slug, version_n) DO NOTHING`,
      [slugs, plan.rows.map((r) => r.hash_new), plan.rows.map((r) => r.written_at), numbers, prune.rows[0]!.id],
    );
    const { rows: _rows, ...summary } = plan;
    return { ...summary, deleted: deleted.rows.length, export_path: exportPath, export_sha256: checksum };
  });
}

type SkipReason = "page_missing" | "page_replaced" | "tombstoned" | "secret";

export interface VersionRestore {
  rows: number;
  inserted: number;
  already_present: number;
  /** Versions not inserted: the page is gone or now a page created after them, a purge tombstoned the content, or it holds a credential. */
  skipped: Array<{ slug: string; version_n: number; reason: SkipReason }>;
  /** Versions whose slug and number are taken by a different stored row: not inserted. */
  conflicts: Array<{ slug: string; version_n: number }>;
}

/** Whether the write path's secret guard would change (or refuse) the version's text. */
function holdsSecret(row: Record<string, unknown>): boolean {
  const where = `page '${String(row.slug)}' version ${String(row.version_n)}`;
  try {
    // A marker of the old, plain form is not a credential: the restore below has it restamped.
    const body = typeof row.body_snapshot === "string" ? keyMarkers(row.body_snapshot) : "";
    if (guardSecrets(body, where).text !== body) return true;
    const reason = typeof row.change_reason === "string" ? keyMarkers(row.change_reason) : "";
    if (guardSecrets(reason, where).text !== reason) return true;
    const findings: SecretFinding[] = [];
    const truth = JSON.parse(keyMarkers(JSON.stringify(row.compiled_truth_snapshot ?? {}))) as unknown;
    return JSON.stringify(guardSecretsDeep(truth, where, findings)) !== JSON.stringify(truth);
  } catch {
    return true; // the guard refuses credentials outright
  }
}

/**
 * Put an export's versions back exactly, in one transaction. Idempotent: a
 * version already present is left alone. A version whose page is gone, whose
 * slug now holds a page created after it, whose content a purge tombstoned,
 * or that holds a credential the write path would redact is skipped; one
 * whose slug and number another stored row holds is a conflict. Both are
 * reported.
 */
export async function restoreVersionPrune(engine: Engine, path: string): Promise<VersionRestore> {
  const exported = readVersionExport(path);
  const secret = exported.rows.filter(holdsSecret).map((r) => ({ slug: String(r.slug), version_n: Number(r.version_n), reason: "secret" as const }));
  const key = (r: { slug: string; version_n: number }) => `${r.slug}\u0000${r.version_n}`;
  const secretKeys = new Set(secret.map(key));
  const candidates = exported.rows.filter((r) => !secretKeys.has(key({ slug: String(r.slug), version_n: Number(r.version_n) })));
  const rows = JSON.stringify(candidates);
  return engine.transaction(async (tx) => {
    const recorded = await tx.query(`SELECT 1 FROM page_version_prunes WHERE export_sha256 = $1 LIMIT 1`, [exported.sha256]);
    if (recorded.rows.length === 0) {
      throw new VersionPruneError("invalid_export", `${path} is not an export a prune of this database recorded; only those restore`);
    }
    const skipped = await tx.query<{ slug: string; version_n: number; reason: SkipReason }>(
      // scope: operator-only the versions named in the owner's export
      `SELECT r.slug, r.version_n,
              CASE WHEN p.slug IS NULL THEN 'page_missing' WHEN p.created_at > r.written_at THEN 'page_replaced' ELSE 'tombstoned' END AS reason
         FROM jsonb_populate_recordset(NULL::page_versions, $1::text::jsonb) r LEFT JOIN pages p ON p.slug = r.slug
        WHERE p.slug IS NULL OR p.created_at > r.written_at
           OR EXISTS (SELECT 1 FROM page_purges pp WHERE pp.source_id = r.source_id AND pp.content_hash = r.hash_new)`,
      [rows],
    );
    const skippedKeys = new Set(skipped.rows.map((r) => key({ slug: r.slug, version_n: Number(r.version_n) })));
    const kept = JSON.stringify(candidates.filter((r) => !skippedKeys.has(key({ slug: String(r.slug), version_n: Number(r.version_n) }))));
    const conflicts = await tx.query<{ slug: string; version_n: number }>(
      // scope: operator-only compares the owner's exported versions with the rows stored under the same keys
      `SELECT r.slug, r.version_n FROM jsonb_populate_recordset(NULL::page_versions, $1::text::jsonb) r
         JOIN page_versions v ON v.slug = r.slug AND v.version_n = r.version_n
        WHERE to_jsonb(v) <> to_jsonb(r)`,
      [kept],
    );
    const inserted = await tx.query<{ slug: string; version_n: number }>(
      // scope: operator-only re-inserts the owner's exported versions under their live pages
      `INSERT INTO page_versions
       SELECT r.* FROM jsonb_populate_recordset(NULL::page_versions, $1::text::jsonb) r
       ON CONFLICT (slug, version_n) DO NOTHING RETURNING slug, version_n`,
      [kept],
    );
    // The rows go back byte for byte; the next start turns the plain markers they hold into keyed ones (marker-restamp.ts).
    if (keyMarkers(kept) !== kept) await tx.query(`UPDATE secret_marker_key SET restamped_at = NULL`);
    // A version back in history is no longer a pruned one.
    await tx.query(
      `DELETE FROM page_version_pruned_hashes h USING unnest($1::text[], $2::int[]) AS r(slug, version_n)
        WHERE h.slug = r.slug AND h.version_n = r.version_n`,
      [inserted.rows.map((r) => r.slug), inserted.rows.map((r) => Number(r.version_n))],
    );
    const byKey = (a: { slug: string; version_n: number }, b: { slug: string; version_n: number }) =>
      a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : a.version_n - b.version_n;
    const skippedAll = [...secret, ...skipped.rows.map((r) => ({ ...r, version_n: Number(r.version_n) }))].sort(byKey);
    return {
      rows: exported.rows.length,
      inserted: inserted.rows.length,
      already_present: exported.rows.length - skippedAll.length - conflicts.rows.length - inserted.rows.length,
      skipped: skippedAll,
      conflicts: conflicts.rows.map((r) => ({ slug: r.slug, version_n: Number(r.version_n) })).sort(byKey),
    };
  });
}
