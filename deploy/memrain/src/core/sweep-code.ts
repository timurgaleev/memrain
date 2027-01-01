/**
 * Code sweep — walks one or more registered code-source roots, mtime-skips
 * unchanged files, calls indexCodeFile() for the rest. Mirrors the shape
 * of `core/sweep.ts sweepVault` so operators reason about both flows the
 * same way.
 *
 * Supported extensions come from `chunkers/parsers.SUPPORTED_EXTENSIONS`
 * — adding a new language flips this set automatically.
 *
 * Failure semantics:
 *   - Parse errors in one file → log to result.errors, continue with the next.
 *   - Missing/unreadable file → silently skipped by the walker.
 *   - WASM load failure → propagates up (hard fail, fixed at boot).
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import type { Storage } from "./storage.ts";
import { CodeFileRefusedError, indexCodeFile, isGeneratedScript } from "./indexer-code.ts";
import { codeEmbedCap } from "./code-embed.ts";
import type { Engine } from "./engine/interface.ts";
import type { EmbedFn } from "./indexer.ts";
import { OperationError } from "./operation-error.ts";
import { getRecipeState, setRecipeState } from "./recipe-state.ts";
import { normalizeSourcePath } from "./indexer.ts";
import { walkFiles } from "./walk.ts";
import { listStaleChunkerDocIds } from "./chunker-version.ts";
import { SUPPORTED_EXTENSIONS } from "./chunkers/parsers.ts";
import { backfillDocumentSources, loadRereadGuard, type StoredDocument } from "./sources.ts";
import { LEGACY_DATA_DIR } from "./brand.ts";
import { startLockHeartbeat, tryAcquireDbLock, type DbLockHandle } from "./db-lock.ts";
import { CODE_SWEEP_JOB_KIND } from "./jobs/kinds.ts";
import { recordRefusedFiles, type RefusedFile } from "./sweep.ts";
import {
  codePruneAutoEnabled,
  heldCodePruneDocIds,
  openCodePruneDocIds,
  releaseCodePruneHold,
  pruneCodeRoots,
  restoreCodePrunes,
  type CodePruneResult,
  type CodeWalkEvidence,
} from "./code-prune.ts";

export interface SweepCodeOptions {
  /** Filesystem roots to sweep (each becomes its own source). */
  paths: readonly string[];
  /** Directory basenames to skip. Defaults cover common build artifacts. */
  ignore?: readonly string[];
  /** When true, re-index every file regardless of mtime. */
  force?: boolean;
  /** Sleep this many ms between consecutive file indexes. */
  perFileDelayMs?: number;
  /** Stop after this many *re-indexes* (skipped files don't count). */
  maxFiles?: number;
  /**
   * Force-reindex documents whose stamped `chunker_version` is below
   * CODE_CHUNKER_VERSION (migration 052), even when mtime is unchanged — the
   * code half of `reindex --rechunk-stale`, same shape as `sweepVault`.
   *
   * Without it a CODE_CHUNKER_VERSION bump drains only via `--all`, because an
   * unchanged file mtime-skips no matter how old its chunks are. Targeted, not
   * free: on a bump EVERY code doc is stale, so the first run re-parses the
   * whole corpus; what it buys over `--all` is that already-current files are
   * skipped, so the run is resumable and the second run costs nothing.
   */
  forceStaleChunker?: boolean;
  /**
   * After a complete walk, soft-delete the documents of files gone from each
   * root (core/code-prune.ts, within its valve). Defaults to
   * `MEMRAIN_CODE_PRUNE` (on).
   */
  prune?: boolean;
  /** Stops the walk before the next file once it aborts. */
  signal?: AbortSignal;
  /** Asked before each file that has to be read again; true stops the walk there (`interrupted`). */
  pause?: () => Promise<boolean>;
  /** What earlier rounds of this sweep already reserved of its embedding limit, and where to keep the sum after each file. */
  reserved?: { usd: number; save(usd: number): Promise<unknown> };
  /** Embedder; the indexer's own when absent. */
  embedFn?: EmbedFn;
}

export interface SweepCodeResult {
  /** The walk stopped early (`signal`, `pause`, or its lock went to another sweep); the next one goes on from there. */
  interrupted?: true;
  /** Files were left for the next walk (`interrupted`, or `maxFiles` reached). */
  partial?: true;
  scanned: number;
  reindexed: number;
  skipped: number;
  parseErrors: number;
  errors: { path: string; message: string }[];
  /** Per-root file counts. Useful for the empty-root WARNING in serve.ts. */
  perRoot: { root: string; files: number; missing: boolean }[];
  /**
   * `forceStaleChunker` only: ids of chunker-stale code documents the walk never
   * reached (file deleted/moved, under an ignored dir, or indexed from a path
   * outside the configured roots). They stay stale until their file reappears or
   * they are purged — surfaced so the run signals the gap instead of reporting
   * a clean drain. Same contract as `SweepResult.staleChunkerUnreached`.
   */
  staleChunkerUnreached?: string[];
  /** Chunks this walk wrote without a vector (the embedding cap or an embed failure). */
  embeddingDeferred?: number;
  /** What the prune of deleted files did, per root (absent when pruning is off). */
  prune?: CodePruneResult;
  /** Pruned documents whose file came back; the walk made them live again. */
  restored?: number;
  /** The roots this walk could not read to the end, and why: what is stored of them may be old. Absent when it read all. */
  unread?: { root: string; why: string }[];
}

// Default ignore set for the CODE sweep. Intentionally narrower than
// `sweep.ts`'s markdown ignores: a code repo can legitimately contain
// a directory named after the project (this repo's package directory
// is one). The bare name here would basename-match it and silently skip
// the entire source tree we wanted to index, so it is never listed, under
// either name. The local data dirs are dotted (`.memrain`, and `.memex`
// from before the rename); those never appear as a real source directory.
const DEFAULT_IGNORES: readonly string[] = [
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".cache",
  ".turbo",
  ".memrain",
  LEGACY_DATA_DIR,
  "wasm",
  "vendor",
  "__pycache__",
  ".venv",
  "venv",
  ".pytest_cache",
];

/**
 * Walk `root` the way the sweep does, without indexing: what the walk could
 * prove about the root, for `memrain code prune`.
 */
export function walkCodeRoot(root: string, ignore: readonly string[] = []): CodeWalkEvidence {
  const evidence: CodeWalkEvidence = {
    root: normalizeSourcePath(root),
    missing: !existsSync(root),
    files: 0,
    walkErrors: 0,
    partial: false,
  };
  if (evidence.missing) return evidence;
  const skip = new Set([...ignore, ...DEFAULT_IGNORES]);
  for (const _ of walkFiles(root, {
    extensions: SUPPORTED_EXTENSIONS,
    ignore: skip,
    onError: () => { evidence.walkErrors++; },
  })) {
    evidence.files++;
  }
  return evidence;
}

function shortHash(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 16);
}

function docId(sourcePath: string): string {
  return `doc_${shortHash(sourcePath)}`;
}

/** Held by every code sweep, in the server and in the CLI: two never run side by side, and the code tools see one run. */
export const CODE_SWEEP_LOCK_ID = "memrain-code-sweep";
// Short, so the row of a killed process holds the next sweep up for minutes only; a live one renews it.
const CODE_SWEEP_LOCK_TTL_MINUTES = 5;

/** Another code sweep is running. */
export class CodeSweepBusyError extends Error {
  constructor() {
    super("another code sweep is running; try again when it is done");
    this.name = "CodeSweepBusyError";
  }
}

/** The code roots of this install: MEMRAIN_CODE_PATHS, comma separated. */
export function configuredCodeRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.MEMRAIN_CODE_PATHS ?? "").split(",").map((s) => s.trim()).filter((s) => s.length > 0);
}

/** One path sits at or under the other, on a `/` boundary. */
export function pathsOverlap(a: string, b: string): boolean {
  const x = normalizeSourcePath(a).replace(/\/$/, "");
  const y = normalizeSourcePath(b).replace(/\/$/, "");
  if (x === "" || y === "") return true;
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

/**
 * Walk every code path, mtime-skip, reindex stale. Throws CodeSweepBusyError
 * when another sweep holds the lock.
 */
export async function sweepCodeRoots(
  storage: Storage,
  opts: SweepCodeOptions,
): Promise<SweepCodeResult> {
  const lock = await tryAcquireDbLock(storage.engine(), CODE_SWEEP_LOCK_ID, CODE_SWEEP_LOCK_TTL_MINUTES);
  if (lock === null) throw new CodeSweepBusyError();
  const heartbeat = startLockHeartbeat(lock);
  const startedAt = new Date();
  try {
    const signal = opts.signal ? AbortSignal.any([opts.signal, heartbeat.signal]) : heartbeat.signal;
    const result = await sweepCodeRootsInner(storage, { ...opts, signal }, lock);
    if (!result.partial) {
      await storage.engine().transaction(async (tx) => {
        if (!(await lock.refresh(tx))) return;
        await recordReach(tx, opts.paths, result.unread ?? []);
        if (result.unread === undefined) await settleQueuedSweep(tx, opts.paths, startedAt);
      });
    }
    return result;
  } finally {
    heartbeat.stop();
    await lock.release();
  }
}

/** What the last whole walk of each configured root came to, by normalized root; `why` is null for one read to the end. */
type RootReach = Record<string, { why: string | null; at: string }>;
const REACH = ["code-sweep", "roots"] as const;

async function recordReach(engine: Engine, paths: readonly string[], unread: readonly { root: string; why: string }[]): Promise<void> {
  const at = new Date().toISOString();
  const walked = new Set(paths.map((p) => normalizeSourcePath(p)));
  const why = new Map(unread.map((u) => [normalizeSourcePath(u.root), u.why]));
  const roots = configuredCodeRoots().map((r) => normalizeSourcePath(r));
  if (!roots.some((r) => walked.has(r))) return;
  const before = (await getRecipeState<RootReach>(engine, ...REACH)) ?? {};
  await setRecipeState(engine, ...REACH, Object.fromEntries(roots.flatMap((r) =>
    walked.has(r) ? [[r, { why: why.get(r) ?? null, at }]] : before[r] ? [[r, before[r]]] : [])));
}

/** The configured roots the last whole walk did not read to the end. `never`: no walk met it, though others were walked. */
export async function unreadCodeRoots(engine: Engine): Promise<{ root: string; why: string; never: boolean }[]> {
  const reach = await getRecipeState<RootReach>(engine, ...REACH);
  // No walk has kept a record yet: nothing is known against the index.
  if (reach === null) return [];
  return configuredCodeRoots().flatMap((root): { root: string; why: string; never: boolean }[] => {
    const last = reach[normalizeSourcePath(root)];
    if (last === undefined) return [{ root, why: "no sweep has read it yet", never: true }];
    return last.why === null ? [] : [{ root, why: last.why, never: false }];
  });
}

/** This holder's lock went to another sweep: what it read before may be old by now. */
class CodeSweepLockLostError extends Error {}

/** Code documents stored under `root`: an empty folder that held files before is a mount that is not there, not an emptied repository. */
async function holdsDocuments(engine: Engine, root: string): Promise<boolean> {
  const prefix = `${normalizeSourcePath(root).replace(/\/$/, "")}/`;
  const r = await engine.query(
    // scope: operator-only one of the operator's configured code roots; only whether a row exists
    "SELECT 1 FROM documents d WHERE d.deleted_at IS NULL AND d.frontmatter->>'kind' = 'code' AND left(d.source_path, length($1)) = $1 LIMIT 1",
    [prefix],
  );
  return r.rows.length > 0;
}

/**
 * A whole walk of every configured root does the work of a sweep job that
 * failed, was cancelled, was already waiting when the walk began or lost its
 * worker, so the code tools may trust the index again. A job whose worker lives
 * is the worker's to finish.
 */
async function settleQueuedSweep(engine: Engine, paths: readonly string[], startedAt: Date): Promise<void> {
  const walked = new Set(paths.map((p) => normalizeSourcePath(p)));
  const roots = configuredCodeRoots();
  if (roots.length === 0 || !roots.every((r) => walked.has(normalizeSourcePath(r)))) return;
  await engine.query(
    `UPDATE jobs SET status = 'succeeded', finished_at = NOW(), updated_at = NOW(), lock_until = NULL,
            claim_generation = claim_generation + CASE WHEN status = 'running' THEN 1 ELSE 0 END
      WHERE id = $1 AND kind = $1 AND updated_at <= $2
        AND (status IN ('failed', 'cancelled', 'pending') OR (status = 'running' AND COALESCE(lock_until, NOW()) <= NOW()))`,
    [CODE_SWEEP_JOB_KIND, startedAt],
  );
}

async function sweepCodeRootsInner(
  storage: Storage,
  opts: SweepCodeOptions,
  lock: DbLockHandle,
): Promise<SweepCodeResult> {
  const ignore = new Set([...(opts.ignore ?? []), ...DEFAULT_IGNORES]);
  const result: SweepCodeResult = {
    scanned: 0,
    reindexed: 0,
    skipped: 0,
    parseErrors: 0,
    errors: [],
    perRoot: [],
  };

  // Pull all known last_indexed_mtime in one shot — cheaper than per-file SELECT.
  const known = new Map<string, StoredDocument>();
  const rows = await storage
    .raw()
    .query<{ id: string; source_id: string | null; last_indexed_mtime: number | null }>(
      "SELECT id, source_id, last_indexed_mtime FROM documents",
    );
  for (const r of rows.rows) {
    known.set(r.id, { sourceId: r.source_id, lastIndexedMtime: r.last_indexed_mtime });
  }
  const mayReread = await loadRereadGuard(storage.raw(), opts.paths);

  // Targeted re-chunk: the code-doc ids whose chunks predate the current code
  // chunker version. A walked file in this set is re-indexed regardless of
  // mtime. Kind-narrowed — this walk never sees a markdown file.
  const staleChunkerIds = opts.forceStaleChunker
    ? await listStaleChunkerDocIds(storage.raw(), "code")
    : null;
  const seenStaleIds = staleChunkerIds ? new Set<string>() : null;

  const perFileDelayMs = Math.max(0, opts.perFileDelayMs ?? 0);
  const maxFiles = opts.maxFiles ?? Number.POSITIVE_INFINITY;
  let budgetBroke = false;
  let stopped = false;
  // Paths this walk CONFIRMED as local: either it indexed the file, or it
  // skipped the file because the row already carried a newer index of it. That
  // is the provenance fence for the source classification below — a path the
  // walk merely saw proves nothing about who wrote the row sitting at it.
  const indexed: string[] = [];
  // One embedding cap for the whole walk: a first sweep, or a forced one, must
  // not pay per file without bound, nor add more vectors than the database
  // cache holds.
  const embedCap = await codeEmbedCap(storage.raw(), process.env, opts.reserved?.usd);
  let keptUsd = embedCap.reservedUsd;
  const beforeCommit = async (tx: Engine): Promise<void> => {
    if (!(await lock.refresh(tx))) throw new CodeSweepLockLostError();
  };
  let embeddingDeferred = 0;
  const prune = opts.prune ?? codePruneAutoEnabled();
  // Documents a prune retired whose deletion is still the prune's: when the
  // walk meets one's file again, it is re-indexed and made live (the indexer
  // never revives a deleted document by itself). Loaded even with pruning off,
  // so turning the switch off never strands a document an earlier pass retired.
  const pruned = await openCodePruneDocIds(storage.raw());
  // Documents the operator restored, held back from the automatic pass until
  // the walk sees their file again.
  const held = await heldCodePruneDocIds(storage.raw());
  const evidence: CodeWalkEvidence[] = [];
  const unread: { root: string; why: string }[] = [];

  for (const root of opts.paths) {
    const perRoot = { root, files: 0, missing: !existsSync(root) };
    const walked: CodeWalkEvidence = {
      root: normalizeSourcePath(root),
      missing: perRoot.missing,
      files: 0,
      walkErrors: 0,
      partial: false,
      arrived: [],
    };
    evidence.push(walked);
    if (perRoot.missing) {
      result.perRoot.push(perRoot);
      unread.push({ root, why: "it does not exist" });
      continue;
    }
    let failed = 0;
    const refused: RefusedFile[] = [];
    for (const file of walkFiles(root, {
      extensions: SUPPORTED_EXTENSIONS,
      ignore,
      onError: () => { walked.walkErrors++; },
    })) {
      walked.files++;
      perRoot.files++;
      result.scanned++;
      // Same reason as the vault sweep: indexCodeFile stores the CANONICAL
      // path, so hashing the walked shape instead makes every mtime skip miss
      // whenever a code root is relative — the whole tree re-indexes on every
      // tick and the skip quietly stops being a skip.
      const canonical = normalizeSourcePath(file.path);
      const id = docId(canonical);
      const stored = known.get(id) ?? null;
      // Same fence as the vault sweep: never read a file into a row a remote
      // `index` labelled for another source.
      const verdict = mayReread(canonical, stored);
      if (!verdict.ok) {
        console.warn(`[sweep-code] not indexing ${canonical}: ${verdict.reason}`);
        refused.push({ path: canonical, reason: verdict.reason });
        continue;
      }
      // A returned file may carry an old mtime and new content, so its pruned
      // document is re-indexed first (the write keeps it deleted) and made live
      // only once that succeeded; its old chunks never come back on their own.
      const returned = pruned.has(id);
      if (held.has(id)) {
        held.delete(id);
        try {
          await releaseCodePruneHold(storage.raw(), id);
        } catch (e) {
          result.errors.push({ path: file.path, message: `releasing a prune hold failed: ${(e as Error).message}` });
        }
      }
      const lastIndexed = stored?.lastIndexedMtime ?? null;
      const forcedByChunker = staleChunkerIds?.has(id) ?? false;
      if (forcedByChunker) seenStaleIds!.add(id);
      if (
        !opts.force &&
        !forcedByChunker &&
        !returned &&
        lastIndexed !== null &&
        lastIndexed >= file.mtimeMs
      ) {
        result.skipped++;
        indexed.push(canonical);
        continue;
      }
      if (!stopped) stopped = opts.signal?.aborted === true || (await opts.pause?.()) === true;
      if (stopped || result.reindexed >= maxFiles) {
        budgetBroke = true;
        break;
      }
      // Only a file not stored yet: one a person wrote and a tool took over later is kept up to date.
      if (stored === null && isGeneratedScript(file.path)) {
        result.skipped++;
        continue;
      }
      try {
        // Same re-check as the vault sweep: `known` is a snapshot.
        const out = await indexCodeFile(storage, file.path, { rereadGuard: mayReread, embedCap, beforeCommit, ...(opts.embedFn ? { embedFn: opts.embedFn } : {}) });
        embeddingDeferred += out.embeddingDeferred ?? 0;
        result.reindexed++;
        indexed.push(canonical);
        // A path with no document before this walk: a new file, or one end of a
        // move the prune pairs with the document its old path left behind.
        if (stored === null) walked.arrived!.push(id);
        if (out.hasParseError) result.parseErrors++;
        if (returned) {
          pruned.delete(id);
          const back = await restoreCodePrunes(storage.raw(), { documentId: id }, "file_returned");
          result.restored = (result.restored ?? 0) + back.restored.length;
        }
      } catch (e) {
        if (e instanceof CodeSweepLockLostError) {
          stopped = budgetBroke = true;
          break;
        }
        // A file refused for what it is would be refused the same way each time; any other failure may pass.
        if (!(e instanceof CodeFileRefusedError) && !(e instanceof OperationError)) failed++;
        result.errors.push({
          path: file.path,
          message: e instanceof Error ? e.message : String(e),
        });
      }
      if (opts.reserved && embedCap.reservedUsd !== keptUsd) {
        keptUsd = embedCap.reservedUsd;
        await opts.reserved.save(keptUsd);
      }
      if (perFileDelayMs > 0) {
        await new Promise((res) => setTimeout(res, perFileDelayMs));
      }
    }
    result.perRoot.push(perRoot);
    const why = [
      ...(perRoot.files === 0 && await holdsDocuments(storage.raw(), root) ? ["it is empty, and files were indexed from it before"] : []),
      ...(walked.walkErrors > 0 ? [`${walked.walkErrors} of its folders or files could not be opened`] : []),
      ...(failed > 0 ? [`${failed} of its files could not be indexed`] : []),
    ];
    if (why.length > 0) unread.push({ root, why: why.join("; ") });
    await recordRefusedFiles(storage.raw(), "code", root, refused, !budgetBroke);
  }

  if (!stopped && !(await lock.isHeld())) stopped = budgetBroke = true;
  if (unread.length > 0) result.unread = unread;
  if (prune) {
    if (budgetBroke) for (const w of evidence) w.partial = true;
    try {
      result.prune = await pruneCodeRoots(storage.raw(), evidence, { trigger: "sweep", apply: true });
      logPrune(result.prune);
    } catch (e) {
      result.errors.push({ path: opts.paths.join(", "), message: `code prune failed: ${(e as Error).message}` });
    }
  }

  if (stopped) result.interrupted = true;
  if (budgetBroke) result.partial = true;
  if (embeddingDeferred > 0) {
    result.embeddingDeferred = embeddingDeferred;
  }
  if (embeddingDeferred > 0 && !embedCap.off) {
    console.warn(
      `[code] ${embeddingDeferred} chunk(s) stored without a vector this sweep ` +
        `(${embedCap.stopReason ?? "an embed failed"}); \`memrain embed --code\` fills them`,
    );
  }

  // Only meaningful on a COMPLETE walk: a maxFiles break leaves later stale
  // files unwalked-but-not-orphaned (they resume next run), so don't flag them.
  if (staleChunkerIds && seenStaleIds && !budgetBroke) {
    const unreached = [...staleChunkerIds].filter((id) => !seenStaleIds.has(id));
    if (unreached.length > 0) result.staleChunkerUnreached = unreached;
  }

  // indexCodeFile writes no source (a trusted local caller must not be fenced
  // from rows another source owns), so the registered path prefixes classify the
  // walked files afterwards. A failure here leaves the walk's own result
  // standing — the next sweep retries the classification.
  try {
    await backfillDocumentSources(storage.raw(), indexed);
  } catch (e) {
    result.errors.push({
      path: opts.paths.join(", "),
      message: `source classification failed: ${(e as Error).message}`,
    });
  }

  return result;
}

function logPrune(r: CodePruneResult): void {
  if (r.sweep_id) {
    console.log(
      `[code] pruned ${r.pruned} document(s) of deleted files (sweep ${r.sweep_id}); ` +
        `\`memrain code restore --sweep ${r.sweep_id}\` undoes it`,
    );
  }
  for (const root of r.roots) {
    if ((root.moved ?? 0) > 0) {
      console.log(`[code] ${root.moved} document(s) under ${root.root} moved to a new path; their old paths were retired`);
    }
    if (root.reason === "mass_delete") {
      console.warn(
        `[code] prune withheld for ${root.root}: ${root.missing} of ${root.live} code document(s) have no file; ` +
          "`memrain code prune` lists them, `memrain code prune --apply --allow-mass-delete` retires them",
      );
    } else if (root.reason === "walk_errors") {
      console.warn(`[code] prune skipped for ${root.root}: the walk could not read part of it`);
    }
  }
}
