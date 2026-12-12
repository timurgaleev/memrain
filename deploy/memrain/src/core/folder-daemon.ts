/**
 * `folder_sync` as a scheduled daemon: every 15 minutes the scheduler queues
 * one full rescan per folder source. Between rescans the folder watcher
 * (folder-watch.ts) queues a run soon after a file changes; the rescan is the
 * safety net for the changes a watcher misses (network shares often send no
 * events, and a drive plugged back in starts a new watch only after a run).
 *
 * Off by default (`defaultEnabled: false`, and the scheduler itself needs
 * MEMRAIN_DAEMONS=1). Paid: new and changed pages are embedded, so it also
 * waits for a brain-wide daily cap (MEMRAIN_DAILY_BUDGET_USD), like
 * connector_sync.
 */
import type { Engine } from "./engine/interface.ts";
import type { DaemonSpec, DaemonTarget } from "./daemons/registry.ts";
import { FOLDER_SYNC_JOB_KIND } from "./jobs/kinds.ts";

export const FOLDER_SYNC_TIMEOUT_MS = 30 * 60_000;

/** Every registered folder source. */
export async function folderSyncTargets(engine: Engine): Promise<DaemonTarget[]> {
  // scope: operator-only the scheduler queues one run per folder source; each run reads only its own source's files
  const r = await engine.query<{ source_id: string }>(`SELECT source_id FROM folder_sources ORDER BY source_id`);
  return r.rows.map(row => ({ sourceId: row.source_id }));
}

export const FOLDER_SYNC_DAEMON: DaemonSpec = {
  name: "folder_sync",
  kind: FOLDER_SYNC_JOB_KIND,
  schedule: { cron: "*/15 * * * *" },
  lane: "long",
  paid: true,
  defaultCapUsdPerDay: 5,
  defaultEnabled: false,
  targets: folderSyncTargets,
  timeoutMs: FOLDER_SYNC_TIMEOUT_MS,
  // A failed run is redone by the next window.
  maxRetries: 0,
};
