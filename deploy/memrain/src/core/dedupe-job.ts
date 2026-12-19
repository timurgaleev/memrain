/** The `dedupe_auto` job handler behind the scheduler's gate (MEMRAIN_DAEMONS, pauses, the daemon's enabled switch). */
import type { Storage } from "./storage.ts";
import { DEFAULT_DAEMON_SOURCE } from "./daemons/registry.ts";
import { registerDaemonHandler } from "./daemons/scheduler.ts";
import { applyAutoMerges } from "./dedupe-auto.ts";
import { DEDUPE_AUTO_DAEMON } from "./dedupe-daemon.ts";

/** Accept the `dedupe_auto` kind in this process; serve calls this at boot. */
export function registerDedupeAutoDaemon(storage: Storage, opts: { env?: NodeJS.ProcessEnv } = {}): void {
  registerDaemonHandler(storage.engine(), DEDUPE_AUTO_DAEMON, async (payload, ctx) => {
    const sourceId = typeof payload.sourceId === "string" ? payload.sourceId : DEFAULT_DAEMON_SOURCE;
    const { plan, outcomes } = await applyAutoMerges(storage, { sourceId, ...(ctx.signal ? { signal: ctx.signal } : {}) });
    return {
      planned: plan.pairs.length, set_aside: plan.set_aside.length,
      merged: outcomes.filter((o) => o.merged).length, merge_ids: outcomes.flatMap((o) => (o.merge_id !== undefined ? [o.merge_id] : [])),
    };
  }, opts.env ? { env: opts.env } : {});
}
