/**
 * The `folder_sync` job handler, and the watcher that queues a run soon after
 * a file in a folder source changes.
 *
 * The handler runs one sync (folder-sync.ts) behind the scheduler's gate
 * (MEMRAIN_DAEMONS, pauses, the daemon's enabled switch, the brain's daily
 * cap). In serve, a run that found the folder online also makes sure it is
 * watched; a run that found it offline stops its watch. So a folder starts
 * being watched after its first run, and a drive plugged back in after the
 * first rescan that sees it.
 *
 * Watching uses chokidar with the folder's excludes. Events are debounced per
 * source (MEMRAIN_FOLDER_WATCH_DEBOUNCE_MS, default 5000; a steady stream of
 * changes still queues a run at least every ten debounce periods), and a run
 * is queued only when none is already waiting for that source. Network shares
 * often deliver no change events: MEMRAIN_FOLDER_WATCH_POLL=1 polls instead,
 * and the periodic rescan catches whatever a watch misses either way.
 * MEMRAIN_FOLDER_WATCH=0 turns watching off.
 */
import { basename, relative, sep } from "node:path";
import { watch, type FSWatcher } from "chokidar";
import type { Storage } from "./storage.ts";
import type { Engine } from "./engine/interface.ts";
import { registerDaemonHandler } from "./daemons/scheduler.ts";
import { FOLDER_SYNC_DAEMON, FOLDER_SYNC_TIMEOUT_MS } from "./folder-daemon.ts";
import { FOLDER_SYNC_JOB_KIND } from "./jobs/kinds.ts";
import { Queue } from "./jobs/queue.ts";
import { UnrecoverableJobError } from "./jobs/types.ts";
import { OperationError } from "./operation-error.ts";
import { isExcluded, isIncluded } from "./folder-files.ts";
import { folderRules, getFolderSource, type FolderSourceRow } from "./folder-source.ts";
import { syncFolderSource } from "./folder-sync.ts";

export interface FolderWatchSettings {
  enabled: boolean;
  debounceMs: number;
  poll: boolean;
}

const DEFAULT_DEBOUNCE_MS = 5_000;
const MAX_WAIT_PERIODS = 10;

export function folderWatchSettings(env: NodeJS.ProcessEnv = process.env): FolderWatchSettings {
  const raw = (env.MEMRAIN_FOLDER_WATCH_DEBOUNCE_MS ?? "").trim();
  const n = Number(raw);
  return {
    enabled: (env.MEMRAIN_FOLDER_WATCH ?? "1").trim() !== "0",
    debounceMs: raw !== "" && Number.isSafeInteger(n) && n >= 0 ? n : DEFAULT_DEBOUNCE_MS,
    poll: (env.MEMRAIN_FOLDER_WATCH_POLL ?? "").trim() === "1",
  };
}

interface Watched {
  root: string;
  watcher: FSWatcher;
  timer: ReturnType<typeof setTimeout> | null;
  firstEventAt: number | null;
}

/** One chokidar watch per folder source; a change calls `onChange(sourceId)` once it settles. */
export class FolderWatchers {
  private readonly watched = new Map<string, Watched>();

  constructor(
    private readonly onChange: (sourceId: string) => Promise<void>,
    private readonly settings: Pick<FolderWatchSettings, "debounceMs" | "poll">,
  ) {}

  /** Watch the source's root, replacing a watch on an older root. */
  async ensure(source: FolderSourceRow): Promise<void> {
    const current = this.watched.get(source.source_id);
    if (current?.root === source.root_path) return;
    if (current) await this.close(source.source_id);
    const root = source.root_path;
    const rules = folderRules(source);
    const watcher = watch(root, {
      ignoreInitial: true,
      followSymlinks: false,
      usePolling: this.settings.poll,
      ignored: (path: string) => {
        const rel = relative(root, path).split(sep).join("/");
        return rel !== "" && !rel.startsWith("..") && isExcluded(rel, basename(path), rules);
      },
    });
    const entry: Watched = { root, watcher, timer: null, firstEventAt: null };
    watcher.on("all", (event: string, path: string) => {
      const rel = relative(root, path).split(sep).join("/");
      const isFileEvent = event === "add" || event === "change" || event === "unlink";
      if (isFileEvent && !isIncluded(rel, basename(path), rules)) return;
      this.schedule(source.source_id, entry);
    });
    // An unplugged drive or a dropped share: stop watching; the next rescan
    // marks the source offline, and the first run that finds it again re-watches.
    watcher.on("error", (e: unknown) => {
      console.warn(`[folder-watch] ${source.source_id}: ${e instanceof Error ? e.message : String(e)}; watch stopped`);
      void this.close(source.source_id);
    });
    this.watched.set(source.source_id, entry);
  }

  isWatching(sourceId: string): boolean {
    return this.watched.has(sourceId);
  }

  async close(sourceId: string): Promise<void> {
    const w = this.watched.get(sourceId);
    if (!w) return;
    this.watched.delete(sourceId);
    if (w.timer) clearTimeout(w.timer);
    await w.watcher.close();
  }

  async closeAll(): Promise<void> {
    for (const id of [...this.watched.keys()]) await this.close(id);
  }

  private schedule(sourceId: string, w: Watched): void {
    const now = Date.now();
    w.firstEventAt ??= now;
    if (w.timer) clearTimeout(w.timer);
    const overdue = now - w.firstEventAt >= this.settings.debounceMs * MAX_WAIT_PERIODS;
    w.timer = setTimeout(() => {
      w.timer = null;
      w.firstEventAt = null;
      this.onChange(sourceId).catch((e: unknown) => {
        console.warn(`[folder-watch] ${sourceId}: could not queue a sync: ${e instanceof Error ? e.message : String(e)}`);
      });
    }, overdue ? 0 : this.settings.debounceMs);
  }
}

/** Queue a run for the source unless one is already waiting: that run will see the change. */
export async function enqueueFolderSync(engine: Engine, sourceId: string, now: number = Date.now()): Promise<boolean> {
  const waiting = await engine.query(
    `SELECT 1 FROM jobs WHERE kind = $1 AND status = 'pending' AND payload->>'sourceId' = $2 LIMIT 1`,
    [FOLDER_SYNC_JOB_KIND, sourceId],
  );
  if (waiting.rows.length > 0) return false;
  await new Queue(engine).enqueue({
    id: `${FOLDER_SYNC_JOB_KIND}:${sourceId}:watch:${now}`,
    kind: FOLDER_SYNC_JOB_KIND,
    payload: { sourceId, trigger: "watch" },
    timeoutMs: FOLDER_SYNC_TIMEOUT_MS,
    maxRetries: 0,
  });
  return true;
}

let serveWatchers: FolderWatchers | null = null;

/**
 * Accept the `folder_sync` kind in this process, behind the daemon gate.
 * With `watch` (serve), runs also start and stop the folder watches.
 */
export function registerFolderSyncDaemon(storage: Storage, opts: { env?: NodeJS.ProcessEnv; watch?: boolean } = {}): void {
  const settings = folderWatchSettings(opts.env ?? process.env);
  const watchers = opts.watch && settings.enabled
    ? (serveWatchers ??= new FolderWatchers(async id => void await enqueueFolderSync(storage.engine(), id), settings))
    : null;
  registerDaemonHandler(storage.engine(), FOLDER_SYNC_DAEMON, async (payload) => {
    const sourceId = payload.sourceId;
    if (typeof sourceId !== "string" || sourceId === "") throw new UnrecoverableJobError("folder_sync payload needs a sourceId");
    let result;
    try {
      result = await syncFolderSource(storage, sourceId);
    } catch (e) {
      if (e instanceof OperationError && e.code === "invalid_params") throw new UnrecoverableJobError(e.message);
      throw e;
    }
    if (watchers && result.status === "offline") await watchers.close(sourceId);
    else if (watchers && result.status !== "locked") {
      const source = await getFolderSource(storage.engine(), sourceId);
      if (source) await watchers.ensure(source);
    }
    return { ...result };
  }, opts.env ? { env: opts.env } : {});
}

/** Stop every watch serve started (shutdown). */
export async function stopFolderWatchers(): Promise<void> {
  await serveWatchers?.closeAll();
}
