/**
 * Folder sources: a registered source of kind `folder` that mirrors one
 * directory into pages (folder-sync.ts does the mirroring). This module holds
 * the registration and the state the sync keeps per source and per file
 * (migration 202).
 *
 * The source's `path_prefix` is `folder:<id>`, not the directory: the prefix
 * classifies swept vault files by their path, and a folder's pages are not
 * swept files.
 */
import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { Engine } from "./engine/interface.ts";
import { OperationError } from "./operation-error.ts";
import { getSource, registerSource } from "./sources.ts";
import { trimChars, type FolderRules } from "./folder-files.ts";

/** A folder source id names its slug namespace (`folders/<id>/`), so it is slug-shaped. */
export const FOLDER_SOURCE_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export type FolderStatus = "pending" | "online" | "offline";

export interface FolderSourceRow {
  source_id: string;
  root_path: string;
  include_globs: string[];
  exclude_globs: string[];
  status: FolderStatus;
  last_scan_at: string | null;
  last_error: string | null;
  last_result: Record<string, unknown> | null;
}

export interface FolderFileRow {
  rel_path: string;
  slug: string;
  size: number;
  mtime_ms: number;
  sha256: string | null;
  status: "synced" | "failed";
  reason_code: string | null;
  reason: string | null;
  retryable: boolean;
  /** Tries in a row in which the model could not read the image. */
  attempts?: number;
  /** The image failed lately: it is not sent to the model again yet. */
  ocr_waits?: boolean;
}

export interface AddFolderSourceOptions {
  root: string;
  id?: string;
  include?: readonly string[];
  exclude?: readonly string[];
}

/** `folder-<last path segment>` for a root given without `--id`. */
export function defaultFolderSourceId(root: string): string {
  const last = resolve(root).split(/[\\/]/).filter(Boolean).pop() ?? "root";
  const slug = trimChars(last.toLowerCase().replace(/[^a-z0-9]+/g, "-"), "-");
  return trimChars(`folder-${slug || "root"}`.slice(0, 63), "-", "end");
}

export function folderRules(row: Pick<FolderSourceRow, "include_globs" | "exclude_globs">): FolderRules {
  return { include: row.include_globs, exclude: row.exclude_globs };
}

const COLS = `source_id, root_path, include_globs, exclude_globs, status,
  last_scan_at::text AS last_scan_at, last_error, last_result`;

/**
 * Register a folder source, or change the root and globs of one already
 * registered. The root must be an absolute path to a directory that exists
 * now; an id that names a source of another kind is refused.
 */
export async function addFolderSource(engine: Engine, opts: AddFolderSourceOptions): Promise<FolderSourceRow> {
  if (!isAbsolute(opts.root)) {
    throw new OperationError("invalid_params", `--path must be absolute (got ${JSON.stringify(opts.root)})`);
  }
  const root = resolve(opts.root);
  let isDir = false;
  try {
    isDir = (await stat(root)).isDirectory();
  } catch {
    // Reported below.
  }
  if (!isDir) throw new OperationError("invalid_params", `${root} is not an existing directory`);
  const id = opts.id ?? defaultFolderSourceId(root);
  if (!FOLDER_SOURCE_ID_RE.test(id)) {
    throw new OperationError("invalid_params", `source id ${JSON.stringify(id)} must be lowercase letters, digits and '-' (up to 63)`);
  }
  for (const g of [...(opts.include ?? []), ...(opts.exclude ?? [])]) {
    if (g.length > 512) throw new OperationError("invalid_params", "a glob is longer than 512 characters");
  }
  const existing = await getSource(engine, id);
  if (existing && existing.kind !== "folder") {
    throw new OperationError("invalid_params", `source '${id}' exists with kind '${existing.kind}', not 'folder'`);
  }
  if (!existing) {
    await registerSource(engine, { id, kind: "folder", pathPrefix: `folder:${id}`, description: `Folder ${root}` });
  }
  const r = await engine.query<FolderSourceRow>(
    `INSERT INTO folder_sources (source_id, root_path, include_globs, exclude_globs)
     VALUES ($1, $2, $3::text[], $4::text[])
     ON CONFLICT (source_id) DO UPDATE SET
       root_path = EXCLUDED.root_path,
       include_globs = EXCLUDED.include_globs,
       exclude_globs = EXCLUDED.exclude_globs,
       updated_at = now()
     RETURNING ${COLS}`,
    [id, root, [...(opts.include ?? [])], [...(opts.exclude ?? [])]],
  );
  return r.rows[0]!;
}

export async function getFolderSource(engine: Engine, sourceId: string): Promise<FolderSourceRow | null> {
  const r = await engine.query<FolderSourceRow>(`SELECT ${COLS} FROM folder_sources WHERE source_id = $1`, [sourceId]);
  return r.rows[0] ?? null;
}

export async function listFolderSources(engine: Engine): Promise<FolderSourceRow[]> {
  // scope: operator-only the operator's status listing and the daemon's targets cover every folder source
  const r = await engine.query<FolderSourceRow>(`SELECT ${COLS} FROM folder_sources ORDER BY source_id`);
  return r.rows;
}

export async function folderFileRows(engine: Engine, sourceId: string): Promise<FolderFileRow[]> {
  const r = await engine.query<FolderFileRow & { size: string | number; mtime_ms: string | number }>(
    // Each try is paid, so a failed image waits an hour, then twice as long each time, up to 128 hours.
    `SELECT rel_path, slug, size, mtime_ms, sha256, status, reason_code, reason, retryable, attempts,
            coalesce(reason_code = 'ocr_failed' AND updated_at + power(2, least(attempts - 1, 7)) * interval '1 hour' > now(), false) AS ocr_waits
       FROM folder_files WHERE source_id = $1`,
    [sourceId],
  );
  return r.rows.map(row => ({ ...row, size: Number(row.size), mtime_ms: Number(row.mtime_ms) }));
}

/**
 * The pages whose file may hold more than they do: stored in part, or by a
 * version that did not say. A page in the trash stays there until its file
 * changes, and an image is not read for this: a model does that, for money.
 */
export async function maybePartSlugs(engine: Engine, sourceId: string): Promise<Set<string>> {
  const r = await engine.query<{ slug: string }>(
    // scope: upstream the folder sync of this one source asks about the pages it wrote
    `SELECT f.slug FROM folder_files f JOIN pages p ON p.slug = f.slug AND p.source_id = f.source_id
      WHERE f.source_id = $1 AND f.status = 'synced' AND p.deleted_at IS NULL
        AND (f.reason_code = 'cut_short'
          OR (f.reason IS NULL AND NOT jsonb_exists(p.compiled_truth, 'truncated') AND p.compiled_truth->'source_file'->>'format' <> 'image'))`,
    [sourceId],
  );
  return new Set(r.rows.map(row => row.slug));
}

/** Per source: files with a page, files without one, and the newest failures with their reasons. */
export async function folderFileSummary(engine: Engine, sourceId: string, failureLimit = 20): Promise<{
  synced: number;
  failed: number;
  failures: Array<{ path: string; code: string | null; reason: string | null }>;
}> {
  const counts = await engine.query<{ status: string; n: string | number }>(
    `SELECT status, count(*) AS n FROM folder_files WHERE source_id = $1 GROUP BY status`,
    [sourceId],
  );
  const n = (s: string) => Number(counts.rows.find(r => r.status === s)?.n ?? 0);
  const failures = await engine.query<{ rel_path: string; reason_code: string | null; reason: string | null }>(
    `SELECT rel_path, reason_code, reason FROM folder_files
      WHERE source_id = $1 AND status = 'failed' ORDER BY updated_at DESC, rel_path LIMIT $2`,
    [sourceId, failureLimit],
  );
  return {
    synced: n("synced"),
    failed: n("failed"),
    failures: failures.rows.map(r => ({ path: r.rel_path, code: r.reason_code, reason: r.reason })),
  };
}

export async function upsertFolderFile(engine: Engine, sourceId: string, row: FolderFileRow): Promise<void> {
  await engine.query(
    `INSERT INTO folder_files (source_id, rel_path, slug, size, mtime_ms, sha256, status, reason_code, reason, retryable, attempts, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
     ON CONFLICT (source_id, rel_path) DO UPDATE SET
       slug = EXCLUDED.slug, size = EXCLUDED.size, mtime_ms = EXCLUDED.mtime_ms, sha256 = EXCLUDED.sha256,
       status = EXCLUDED.status, reason_code = EXCLUDED.reason_code, reason = EXCLUDED.reason,
       retryable = EXCLUDED.retryable, attempts = EXCLUDED.attempts, updated_at = now()`,
    [sourceId, row.rel_path, row.slug, row.size, row.mtime_ms, row.sha256, row.status, row.reason_code, row.reason, row.retryable, row.attempts ?? 0],
  );
}

export async function deleteFolderFile(engine: Engine, sourceId: string, relPath: string): Promise<void> {
  await engine.query(`DELETE FROM folder_files WHERE source_id = $1 AND rel_path = $2`, [sourceId, relPath]);
}

/** `last_result.offline_since`: when the scans began to find the folder offline; gone with the first one that reads it. */
export async function recordFolderScan(
  engine: Engine,
  sourceId: string,
  status: Exclude<FolderStatus, "pending">,
  error: string | null,
  result: Record<string, unknown>,
): Promise<void> {
  await engine.query(
    `UPDATE folder_sources SET status = $2, last_error = $3, last_scan_at = now(), updated_at = now(),
            last_result = $4::text::jsonb || CASE WHEN $2 <> 'offline' THEN '{}'::jsonb ELSE jsonb_build_object('offline_since',
              COALESCE(CASE WHEN folder_sources.status = 'offline' THEN COALESCE(last_result->>'offline_since', last_scan_at::text) END, now()::text)) END
      WHERE source_id = $1`,
    [sourceId, status, error, JSON.stringify(result)],
  );
}
