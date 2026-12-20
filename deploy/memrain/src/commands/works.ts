/**
 * `memrain works sync [--json]`: fetch every feed in MEMRAIN_PUBLISHED_FEEDS
 * now and update the published-works catalog (core/published-works.ts), the
 * same run the `published_works` daemon makes every 6 hours.
 */
import { Storage } from "../core/storage.ts";
import { withStorage } from "./with-storage.ts";
import { loadConfig } from "../core/config.ts";
import { syncPublishedWorks } from "../core/published-works.ts";
import { PUBLISHED_FEEDS_ENV } from "../core/published-works-config.ts";

export const WORKS_USAGE = "usage: memrain works sync [--json]";

export async function runWorks(opts: { sub: string; json: boolean; configPath?: string }): Promise<number> {
  if (opts.sub !== "sync") {
    console.error(WORKS_USAGE);
    return 1;
  }
  const storage = new Storage(loadConfig(opts.configPath));
  return withStorage(storage, async () => {
    const results = await syncPublishedWorks(storage);
    if (opts.json) {
      console.log(JSON.stringify({ ok: results.every((r) => r.ok), feeds: results }, null, 2));
    } else if (results.length === 0) {
      console.log(`No feeds: set ${PUBLISHED_FEEDS_ENV} (memrain config set ${PUBLISHED_FEEDS_ENV} "<feed URL> ...").`);
    } else {
      for (const r of results) {
        console.log(r.ok
          ? `${r.feed}: ${r.works} works, ${r.written} written, ${r.unchanged} unchanged, ${r.kept} kept as edited`
          : `${r.feed}: failed (${r.error})`);
      }
    }
    return results.every((r) => r.ok) ? 0 : 1;
  });
}
