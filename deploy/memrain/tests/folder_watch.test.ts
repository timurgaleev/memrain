/**
 * `folder_sync` behind the scheduler and the folder watcher: off by default,
 * paid (waits for a brain cap), one rescan per folder source once enabled, a
 * watch run queued only when none is waiting, and a file change reaching the
 * watcher's callback.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { addFolderSource, getFolderSource } from "../src/core/folder-source.ts";
import { FOLDER_SYNC_DAEMON } from "../src/core/folder-daemon.ts";
import { enqueueFolderSync, FolderWatchers, folderWatchSettings, registerFolderSyncDaemon } from "../src/core/folder-watch.ts";
import { FOLDER_SYNC_JOB_KIND } from "../src/core/jobs/kinds.ts";
import { _resetDaemonsForTesting, getDaemon } from "../src/core/daemons/registry.ts";
import { enqueueDueDaemons } from "../src/core/daemons/scheduler.ts";
import { _resetHandlersForTesting, getHandler } from "../src/core/jobs/handlers.ts";
import type { JobRow } from "../src/core/jobs/types.ts";
import { waitFor } from "./helpers/wait-for.ts";

let tmp: string;
let storage: Storage;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-folder-watch-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

afterEach(() => {
  _resetDaemonsForTesting();
  _resetHandlersForTesting();
});

describe("folder_sync spec and settings", () => {
  // Value: protects=the daemon's defaults; fails_when=it starts on by default or stops waiting for a brain cap; why_new=new; seam=none
  it("is a built-in daemon, off by default, paid, every 15 minutes", () => {
    expect(getDaemon("folder_sync")).toBe(FOLDER_SYNC_DAEMON);
    expect(FOLDER_SYNC_DAEMON).toMatchObject({ kind: FOLDER_SYNC_JOB_KIND, paid: true, defaultEnabled: false, schedule: { cron: "*/15 * * * *" } });
  });

  it("reads the watch settings, falling back on a malformed debounce", () => {
    expect(folderWatchSettings({})).toEqual({ enabled: true, debounceMs: 5000, poll: false });
    expect(folderWatchSettings({ MEMRAIN_FOLDER_WATCH: "0", MEMRAIN_FOLDER_WATCH_DEBOUNCE_MS: "250", MEMRAIN_FOLDER_WATCH_POLL: "1" }))
      .toEqual({ enabled: false, debounceMs: 250, poll: true });
    expect(folderWatchSettings({ MEMRAIN_FOLDER_WATCH_DEBOUNCE_MS: "soon" }).debounceMs).toBe(5000);
  });
});

describe("folder_sync through the scheduler (PGLite)", () => {
  // Value: protects=the gate and the per-source rescan; fails_when=a run happens while disabled or without a brain
  // cap, or an enabled daemon does not queue one run per folder source; why_new=new daemon; seam=none
  it("runs only once enabled and capped, queues one rescan per folder source, and reports an unplugged root offline", async () => {
    const e = storage.engine();
    const root = join(tmp, "usb");
    mkdirSync(root);
    writeFileSync(join(root, "a.md"), "a");
    await addFolderSource(e, { root, id: "usb" });
    rmSync(root, { recursive: true });

    const env = { MEMRAIN_DAEMONS: "1" } as NodeJS.ProcessEnv;
    registerFolderSyncDaemon(storage, { env });
    const handler = getHandler(FOLDER_SYNC_JOB_KIND)!;
    const job = { id: "j" } as JobRow;
    expect(await handler({ sourceId: "usb" }, { job })).toEqual({ skipped: "disabled" });

    await e.query(`INSERT INTO daemon_controls (daemon, source_id, enabled) VALUES ('folder_sync', '*', true)`);
    expect(await handler({ sourceId: "usb" }, { job })).toEqual({ skipped: "no_brain_cap" });

    const capped = { ...env, MEMRAIN_DAILY_BUDGET_USD: "1" } as NodeJS.ProcessEnv;
    const queued = (await enqueueDueDaemons(e, new Date("2026-11-25T12:00:30Z"), { env: capped, log: () => {} }))
      .filter(d => d.daemon === "folder_sync");
    expect(queued.map(d => [d.sourceId, d.outcome])).toEqual([["usb", "queued"]]);

    _resetHandlersForTesting();
    registerFolderSyncDaemon(storage, { env: capped });
    expect(await getHandler(FOLDER_SYNC_JOB_KIND)!({ sourceId: "usb" }, { job })).toMatchObject({ status: "offline", retired: 0 });
    expect((await getFolderSource(e, "usb"))?.status).toBe("offline");
    await expect(getHandler(FOLDER_SYNC_JOB_KIND)!({ sourceId: "gone" }, { job })).rejects.toThrow("no folder source");
  });

  // Value: protects=watch runs coalesce; fails_when=every change event queues another run; why_new=new; seam=none
  it("queues a watch run only when none is waiting for the source", async () => {
    const e = storage.engine();
    await e.query(`DELETE FROM jobs WHERE kind = $1`, [FOLDER_SYNC_JOB_KIND]);
    expect(await enqueueFolderSync(e, "usb", 1)).toBe(true);
    expect(await enqueueFolderSync(e, "usb", 2)).toBe(false);
    expect(await enqueueFolderSync(e, "other", 3)).toBe(true);
    const ids = (await e.query<{ id: string }>(`SELECT id FROM jobs WHERE kind = $1 ORDER BY id`, [FOLDER_SYNC_JOB_KIND])).rows.map(r => r.id);
    expect(ids).toEqual(["folder_sync:other:watch:3", "folder_sync:usb:watch:1"]);
  });
});

/** Waits until no call has arrived for half a second (late events of the last writes included). */
async function settled(calls: readonly string[]): Promise<void> {
  for (let seen = -1; seen !== calls.length;) {
    seen = calls.length;
    await Bun.sleep(500);
  }
}

describe("folder watcher", () => {
  // Value: protects=a change reaches a sync and excluded files do not; fails_when=chokidar events are lost or a
  // lock file triggers a run; why_new=new; seam=none
  it("calls back once a change settles, and ignores excluded files", async () => {
    const root = join(tmp, "watched");
    mkdirSync(root);
    const calls: string[] = [];
    const watchers = new FolderWatchers(async id => { calls.push(id); }, { debounceMs: 50, poll: false });
    try {
      await watchers.ensure({
        source_id: "w", root_path: root, include_globs: [], exclude_globs: [], status: "online",
        last_scan_at: null, last_error: null, last_result: null,
      });
      expect(watchers.isWatching("w")).toBe(true);
      // The watcher reports no "ready": a probe file written until it calls back proves it sees changes, on a loaded
      // machine as on an idle one, instead of a fixed sleep that a slow start outlasts.
      let probe = 0;
      await waitFor(() => {
        writeFileSync(join(root, "probe.md"), String(probe++));
        return calls.length > 0;
      }, { timeoutMs: 10_000, intervalMs: 100, label: "the watcher never saw the probe file" });
      await settled(calls);
      calls.length = 0;
      writeFileSync(join(root, "~$lock.docx"), "lock");
      await Bun.sleep(400);
      expect(calls).toEqual([]);
      writeFileSync(join(root, "a.md"), "a");
      writeFileSync(join(root, "b.md"), "b");
      await waitFor(() => calls.length > 0, { timeoutMs: 10_000, intervalMs: 100, label: "the watcher never reported a.md/b.md" });
      await settled(calls);
      expect(calls).toEqual(["w"]);
    } finally {
      await watchers.closeAll();
    }
    expect(watchers.isWatching("w")).toBe(false);
  }, 120_000);
});
