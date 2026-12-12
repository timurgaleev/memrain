/**
 * One sync run of a folder source: walk the directory, write one page per
 * file, and retire the pages of files that are gone. Read-only towards the
 * folder: nothing here opens a file for writing.
 *
 *   - unchanged: a file whose size and mtime match its row is not read; one
 *     whose bytes hash to the recorded SHA-256 is not written again.
 *   - text: plain text is read as written, documents go through extractText
 *     (folder-files.ts). A file over the extraction byte cap is not read.
 *     A file that yields no text gets no page; its row records why, and is
 *     not retried until the file changes (a timeout is retried).
 *   - writing: putPage as outside text, so the secret scan runs on the body,
 *     title and truth, then mirrorPage with `remote`, so the content-sanity
 *     quarantine and the write gate judge the text and gate-owned frontmatter
 *     in a file is stripped rather than honoured. The page's truth carries
 *     `source_file` (root, path, mtime, size, sha256, format).
 *   - renames: a vanished file whose bytes reappear under a new path moves its
 *     page with renamePage, which keeps the history and leaves a redirect;
 *     when the new slug is taken the old page is retired and a new one
 *     written. A move is one for one, so the mass-delete guard skips it.
 *   - deletions: only after a complete walk, only for files that are really
 *     gone, and past the guard `memrain reindex --reconcile-deletes` uses:
 *     more than 50, or more than one that is also more than 25% of the
 *     source's pages, are held unless `allowMassDelete`.
 *   - offline: a root that is missing, unreadable or empty while pages exist
 *     (an unplugged drive, an unmounted share) marks the source offline and
 *     retires nothing.
 *
 * Runs of one source exclude each other through a worker_lock row.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Storage } from "./storage.ts";
import type { EmbedFn } from "./indexer.ts";
import { deletePage, putPage, renamePage } from "./pages.ts";
import { mirrorPage, removePageFromSearch } from "./page-index.ts";
import { syncWikilinksForPage } from "./links.ts";
import { purgeFenceFactsForPage } from "./facts-reconcile.ts";
import { logIngest } from "./ingest-log.ts";
import { OperationError } from "./operation-error.ts";
import { SecretRejectedError } from "./secret-scan.ts";
import { extractLimitsFromEnv, unsupportedRefusalIsStale } from "./file-extract.ts";
import { acquireWorkerLock, heartbeatWorkerLock, releaseWorkerLock } from "./jobs/worker-lock.ts";
import {
  extractFailureIsFinal,
  fileText,
  FolderRootUnavailable,
  folderSlug,
  sha256Hex,
  walkFolder,
  type FolderEntry,
} from "./folder-files.ts";
import {
  deleteFolderFile,
  folderFileRows,
  folderRules,
  getFolderSource,
  recordFolderScan,
  upsertFolderFile,
  type FolderFileRow,
  type FolderSourceRow,
} from "./folder-source.ts";

const LOCK_TTL_SEC = 600;
/** Beat well inside the lock's TTL: one file can take the whole extraction timeout. */
const HEARTBEAT_MS = 60_000;
const MASS_DELETE_COUNT = 50;
const MASS_DELETE_SHARE = 0.25;
const FAILURE_SAMPLE = 20;

export interface FolderSyncOptions {
  /** Retire more than 50 pages, or more than 25% of the source's pages, in one run. */
  allowMassDelete?: boolean;
  /** Test seam for the search mirror's embeddings. */
  embedFn?: EmbedFn;
}

export type FolderSyncStatus = "ok" | "partial" | "offline" | "locked";

export interface FolderSyncResult {
  source_id: string;
  root: string;
  status: FolderSyncStatus;
  scanned: number;
  created: number;
  updated: number;
  unchanged: number;
  renamed: number;
  retired: number;
  failed: number;
  /** Files whose earlier failure stands: unchanged since, so not tried again. */
  failed_unchanged: number;
  /** Deletions the mass-delete guard held; nothing was retired. */
  deletions_held: number;
  errors: string[];
  failures: Array<{ path: string; code: string; reason: string }>;
}

/** The mass-delete verdict `reconcileDeletedDocuments` applies, on a folder's pages. */
export function folderMassDelete(missing: number, live: number): boolean {
  return missing > MASS_DELETE_COUNT || (missing > 1 && missing > live * MASS_DELETE_SHARE);
}

function emptyResult(source: FolderSourceRow, status: FolderSyncStatus): FolderSyncResult {
  return {
    source_id: source.source_id, root: source.root_path, status,
    scanned: 0, created: 0, updated: 0, unchanged: 0, renamed: 0, retired: 0, failed: 0, failed_unchanged: 0,
    deletions_held: 0, errors: [], failures: [],
  };
}

/** Refusals a retry of the same bytes would meet again. */
function writeFailureIsFinal(e: OperationError): boolean {
  return e instanceof SecretRejectedError || ["permission_denied", "invalid_params", "unsupported", "page_too_large"].includes(e.code);
}

type WriteOutcome = "created" | "updated" | "unchanged" | "mirror_failed";

/** A row whose file has a page: its sha256 is what that page was written from. */
function hasPage(row: FolderFileRow): boolean {
  return row.sha256 !== null;
}

export function folderSyncLockId(sourceId: string): string {
  return `folder-sync:${sourceId}`;
}

export async function syncFolderSource(storage: Storage, sourceId: string, opts: FolderSyncOptions = {}): Promise<FolderSyncResult> {
  const engine = storage.engine();
  const source = await getFolderSource(engine, sourceId);
  if (!source) throw new OperationError("invalid_params", `no folder source '${sourceId}'`, "Add one with memrain sources add --kind folder --path <dir>.");
  const lockId = folderSyncLockId(sourceId);
  const holder = `folder-sync:${randomUUID()}`;
  if (!(await acquireWorkerLock(engine, lockId, holder, LOCK_TTL_SEC))) {
    return { ...emptyResult(source, "locked"), errors: ["another sync of this source is running"] };
  }
  try {
    const run = new FolderRun(storage, source, opts, () => heartbeatWorkerLock(engine, lockId, holder));
    return await run.execute();
  } finally {
    await releaseWorkerLock(engine, lockId, holder);
  }
}

class FolderRun {
  private readonly result: FolderSyncResult;
  private readonly rows = new Map<string, FolderFileRow>();
  private readonly slugs = new Set<string>();
  /** Vanished files' rows by content hash, for rename detection. */
  private readonly goneByHash = new Map<string, FolderFileRow[]>();
  private readonly consumed = new Set<string>();
  private readonly changed: Array<{ slug: string; body: string }> = [];
  private readonly maxBytes = extractLimitsFromEnv().maxBytes;

  constructor(
    private readonly storage: Storage,
    private readonly source: FolderSourceRow,
    private readonly opts: FolderSyncOptions,
    private readonly heartbeat: () => Promise<boolean>,
  ) {
    this.result = emptyResult(source, "ok");
  }

  private get id(): string {
    return this.source.source_id;
  }

  async execute(): Promise<FolderSyncResult> {
    const engine = this.storage.engine();
    let walk;
    try {
      walk = await walkFolder(this.source.root_path, folderRules(this.source));
    } catch (e) {
      if (!(e instanceof FolderRootUnavailable)) throw e;
      return this.offline(e.message);
    }
    for (const row of await folderFileRows(engine, this.id)) {
      this.rows.set(row.rel_path, row);
      this.slugs.add(row.slug);
    }
    if (walk.entries.length === 0 && [...this.rows.values()].some(hasPage)) {
      return this.offline(`${this.source.root_path} is empty; an unmounted share or drive looks like this, so nothing was retired`);
    }
    const present = new Set(walk.entries.map(e => e.rel));
    for (const row of this.rows.values()) {
      if (present.has(row.rel_path) || row.sha256 === null) continue;
      this.goneByHash.set(row.sha256, [...(this.goneByHash.get(row.sha256) ?? []), row]);
    }
    this.result.errors.push(...walk.errors);
    let beat = Date.now();
    for (const entry of walk.entries) {
      if (Date.now() - beat >= HEARTBEAT_MS) {
        beat = Date.now();
        if (!(await this.heartbeat())) {
          this.result.errors.push("the sync lock was lost; stopping before the deletions");
          this.result.status = "partial";
          return this.finish();
        }
      }
      this.result.scanned++;
      await this.syncEntry(entry, this.rows.get(entry.rel));
    }
    if (walk.complete) {
      await this.retireGone(present);
    } else {
      this.result.errors.push("some directories could not be read; no page was retired this run");
      this.result.status = "partial";
    }
    return this.finish();
  }

  private async offline(reason: string): Promise<FolderSyncResult> {
    const result = { ...this.result, status: "offline" as const, errors: [reason] };
    await recordFolderScan(this.storage.engine(), this.id, "offline", reason, summary(result));
    return result;
  }

  private async finish(): Promise<FolderSyncResult> {
    const engine = this.storage.engine();
    for (const page of this.changed) await syncWikilinksForPage(this.storage, page.slug, page.body, this.id);
    if (this.result.failed > 0 && this.result.status === "ok") this.result.status = "partial";
    if (this.changed.length > 0 || this.result.retired > 0) {
      await logIngest(engine, {
        source_type: "folder-sync",
        source_ref: `folder:${this.id}`,
        pages_updated: this.changed.slice(0, 50).map(p => p.slug),
        summary: `created ${this.result.created}, updated ${this.result.updated}, renamed ${this.result.renamed}, `
          + `retired ${this.result.retired}, failed ${this.result.failed}, unchanged ${this.result.unchanged}`,
        source_id: this.id,
      });
    }
    await recordFolderScan(engine, this.id, "online", this.result.errors[0] ?? null, summary(this.result));
    return this.result;
  }

  private async syncEntry(entry: FolderEntry, row: FolderFileRow | undefined): Promise<void> {
    const sameStat = row !== undefined && row.size === entry.size && row.mtime_ms === entry.mtimeMs;
    if (sameStat && row.status === "synced") {
      this.result.unchanged++;
      return;
    }
    if (sameStat && row.status === "failed" && !row.retryable && !unsupportedRefusalIsStale(row.reason_code, row.reason)) {
      this.result.failed_unchanged++;
      return;
    }
    const slug = row?.slug ?? this.newSlug(entry.rel);
    // The hash of what the page holds, while the file has a page.
    const pageSha = row?.sha256 ?? null;
    if (entry.size > this.maxBytes) {
      await this.fail(entry, slug, pageSha, "oversize", `the file is ${entry.size} bytes, over the ${this.maxBytes}-byte extraction cap`, false);
      return;
    }
    let bytes: Uint8Array;
    try {
      bytes = await readFile(entry.abs);
    } catch (e) {
      await this.fail(entry, slug, pageSha, "read_failed", `the file could not be read (${(e as NodeJS.ErrnoException).code ?? "error"})`, true);
      return;
    }
    const sha256 = sha256Hex(bytes);
    if (row?.status === "synced" && row.sha256 === sha256) {
      await upsertFolderFile(this.storage.engine(), this.id, { ...row, size: entry.size, mtime_ms: entry.mtimeMs });
      this.result.unchanged++;
      return;
    }
    const text = await fileText(bytes, basename(entry.rel));
    if (!text.ok) {
      await this.fail(entry, slug, pageSha, text.code, text.reason, !extractFailureIsFinal(text.code));
      return;
    }
    const move = row === undefined ? await this.moveFrom(sha256, slug) : false;
    let outcome: WriteOutcome;
    try {
      outcome = await this.write(slug, entry, sha256, text.text, text.format, row?.status === "synced");
    } catch (e) {
      if (!(e instanceof OperationError)) throw e;
      await this.fail(entry, slug, pageSha, e.code, e.message, !writeFailureIsFinal(e));
      return;
    }
    if (outcome === "mirror_failed") {
      // The page holds the new text; only search is behind, so the next run retries the mirror.
      await this.fail(entry, slug, sha256, "mirror_failed", "the page was written but its mirror into search failed", true);
      return;
    }
    if (move) this.result.renamed++;
    else if (outcome === "created") this.result.created++;
    else if (outcome === "updated") this.result.updated++;
    else this.result.unchanged++;
    await upsertFolderFile(this.storage.engine(), this.id, {
      rel_path: entry.rel, slug, size: entry.size, mtime_ms: entry.mtimeMs, sha256,
      status: "synced", reason_code: null, reason: null, retryable: false,
    });
  }

  private newSlug(rel: string): string {
    const slug = folderSlug(this.id, rel, s => this.slugs.has(s));
    this.slugs.add(slug);
    return slug;
  }

  /**
   * A new file holding the bytes of a file that vanished this run is that file
   * moved: its page moves to the new slug, keeping its history. When the slug
   * is taken the old page is retired and the caller writes a new one.
   */
  private async moveFrom(sha256: string, slug: string): Promise<boolean> {
    const old = (this.goneByHash.get(sha256) ?? []).find(r =>
      !this.consumed.has(r.rel_path) && !existsSync(join(this.source.root_path, r.rel_path)));
    if (!old) return false;
    this.consumed.add(old.rel_path);
    const r = await renamePage(this.storage, old.slug, slug, { source_id: this.id, written_by: `folder:${this.id}` });
    if (r.renamed) await removePageFromSearch(this.storage, old.slug, this.id);
    else await this.retirePage(old.slug);
    await deleteFolderFile(this.storage.engine(), this.id, old.rel_path);
    return true;
  }

  private async write(
    slug: string,
    entry: FolderEntry,
    sha256: string,
    text: string,
    format: string,
    wasSynced: boolean,
  ): Promise<WriteOutcome> {
    const title = basename(entry.rel);
    const put = await putPage(this.storage, {
      slug,
      type: "note",
      title,
      markdown_body: text,
      compiled_truth: {
        source_file: {
          root: this.source.root_path,
          path: entry.rel,
          mtime: new Date(entry.mtimeMs).toISOString(),
          size: entry.size,
          sha256,
          format,
        },
      },
      written_by: `folder:${this.id}`,
      source_id: this.id,
      // The original stays in the file; the brain keeps no sealed copy of a redacted credential.
      sealSecrets: false,
      outsideText: true,
    });
    if (put.held) throw new OperationError("conflict", `the write was held: ${put.held}`);
    const body = put.outside_body ?? text;
    // A page already settled and unchanged is already searchable.
    if (!put.changed && !put.created && wasSynced) return "unchanged";
    const ok = await mirrorPage(
      this.storage,
      { slug, title, markdown_body: body, content_hash: put.content_hash, source_id: this.id },
      { remote: true, timingLabel: "folder_sync", ...(this.opts.embedFn ? { embedFn: this.opts.embedFn } : {}) },
    );
    if (!ok) return "mirror_failed";
    this.changed.push({ slug, body });
    return put.created ? "created" : put.changed ? "updated" : "unchanged";
  }

  /**
   * Record a file with no current page text. `pageSha` is what the file's page
   * holds when it has one: that page stays until the file reads again or is
   * removed, and the deletion pass still retires it.
   */
  private async fail(entry: FolderEntry, slug: string, pageSha: string | null, code: string, reason: string, retryable: boolean): Promise<void> {
    this.result.failed++;
    if (this.result.failures.length < FAILURE_SAMPLE) this.result.failures.push({ path: entry.rel, code, reason });
    await upsertFolderFile(this.storage.engine(), this.id, {
      rel_path: entry.rel, slug, size: entry.size, mtime_ms: entry.mtimeMs, sha256: pageSha,
      status: "failed", reason_code: code, reason: reason.slice(0, 500), retryable,
    });
  }

  private async retireGone(present: ReadonlySet<string>): Promise<void> {
    const engine = this.storage.engine();
    const gone = [...this.rows.values()].filter(r =>
      !present.has(r.rel_path) && !this.consumed.has(r.rel_path) && !existsSync(join(this.source.root_path, r.rel_path)));
    const pages = gone.filter(hasPage);
    const live = [...this.rows.values()].filter(hasPage).length;
    if (pages.length > 0 && folderMassDelete(pages.length, live) && !this.opts.allowMassDelete) {
      this.result.deletions_held = pages.length;
      this.result.status = "partial";
      this.result.errors.push(`mass_delete_refused: ${pages.length} of ${live} files are gone; pass --allow-mass-delete to retire their pages`);
      // Rows without a page carry nothing to retire.
      for (const r of gone.filter(r => !hasPage(r))) await deleteFolderFile(engine, this.id, r.rel_path);
      return;
    }
    for (const r of gone) {
      if (hasPage(r)) {
        await this.retirePage(r.slug);
        this.result.retired++;
      }
      await deleteFolderFile(engine, this.id, r.rel_path);
    }
  }

  /** Soft-delete a page the way page_delete does: the page, its fence facts, its search mirror. */
  private async retirePage(slug: string): Promise<void> {
    const r = await deletePage(this.storage, slug, `folder:${this.id}`, this.id, { changeReason: "the file was removed from the folder" });
    if (r.held) throw new OperationError("conflict", `retiring ${slug} was held: ${r.held}`);
    if (r.already_deleted) return;
    await purgeFenceFactsForPage(this.storage, slug);
    await removePageFromSearch(this.storage, slug, this.id);
  }
}

function summary(r: FolderSyncResult): Record<string, unknown> {
  const { failures: _failures, ...rest } = r;
  return rest;
}
