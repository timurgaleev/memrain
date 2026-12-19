/**
 * `dedupe_auto` as a scheduled daemon: once a day, for each source with
 * person pages, merge the duplicate pairs dedupe-auto.ts proves (an email or
 * phone only the two pages carry, one name, nothing differing). Free: no
 * model and no network call. Every merge leaves a merge record, so `memrain
 * dedupe undo <id>` takes any of them back.
 *
 * Off by default (`defaultEnabled: false`, and the scheduler itself needs
 * MEMRAIN_DAEMONS=1): run `memrain dedupe auto` first, read its counts, and
 * only then `memrain daemons enable dedupe_auto`.
 */
import type { Engine } from "./engine/interface.ts";
import type { DaemonSpec, DaemonTarget } from "./daemons/registry.ts";

export const DEDUPE_AUTO_JOB_KIND = "dedupe_auto";

/** The sources with at least two live person pages. */
export async function dedupeAutoTargets(engine: Engine): Promise<DaemonTarget[]> {
  // scope: operator-only the scheduler queues one run per source; each run reads and merges only its own source's pages
  const r = await engine.query<{ source_id: string }>(
    `SELECT source_id FROM pages WHERE deleted_at IS NULL AND lower(btrim(type)) = 'person'
      GROUP BY source_id HAVING count(*) > 1 ORDER BY source_id`,
  );
  return r.rows.map((row) => ({ sourceId: row.source_id }));
}

export const DEDUPE_AUTO_DAEMON: DaemonSpec = {
  name: "dedupe_auto",
  kind: DEDUPE_AUTO_JOB_KIND,
  schedule: { cron: "40 4 * * *" },
  lane: "short",
  paid: false,
  defaultEnabled: false,
  targets: dedupeAutoTargets,
  timeoutMs: 10 * 60_000,
  // A failed run is redone the next day; pairs still provable are merged then.
  maxRetries: 0,
};
