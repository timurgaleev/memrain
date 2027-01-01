/**
 * `memrain works`: the catalog of your own publications (core/published-works.ts).
 *   sync            fetch every feed in MEMRAIN_PUBLISHED_FEEDS now, the same run the
 *                   `published_works` daemon makes every 6 hours
 *   list            the stored works, newest first
 *   add <url>       put one article or video into the catalog
 *   refresh <slug>  take a work's new version, also over your own edits
 *   refresh --all   store the full text of works an earlier version kept an excerpt of; says
 *                   how many pages that is and an estimate of the cost, and runs only with --yes
 */
import { Storage } from "../core/storage.ts";
import { withStorage } from "./with-storage.ts";
import { loadConfig } from "../core/config.ts";
import { FetchGuardError } from "../core/net/guarded-fetch.ts";
import { addWork, AddressError, countCatalog, fullTextEstimateUsd, listWorks, refreshWork, syncPublishedWorks, WORKS_PER_PAGE, type AddedWork, type FeedResult, type ListedWork } from "../core/published-works.ts";
import { PUBLISHED_FEEDS_ENV } from "../core/published-works-config.ts";

export const WORKS_USAGE = `usage: memrain works sync [--json]
       memrain works list [--query <words>] [--limit <n>] [--json]
       memrain works add <url> [--json]
       memrain works refresh <slug> | --all [--yes] [--json]`;

export interface WorksOptions {
  sub: string;
  json: boolean;
  /** The address to add, or the page to refresh. */
  target?: string | undefined;
  query?: string | undefined;
  limit?: string | undefined;
  all?: boolean;
  yes?: boolean;
  configPath?: string;
}

function printFeeds(results: FeedResult[], json: boolean): number {
  const ok = results.every((r) => r.ok);
  if (json) {
    console.log(JSON.stringify({ ok, feeds: results }, null, 2));
  } else if (results.length === 0) {
    console.log(`No feeds: set ${PUBLISHED_FEEDS_ENV} (memrain config set ${PUBLISHED_FEEDS_ENV} "<feed URL> ...").`);
  } else {
    for (const r of results) {
      console.log(r.ok
        ? `${r.feed}: ${r.works} works, ${r.written} written, ${r.unchanged} unchanged, ${r.kept} kept as edited`
        : `${r.feed}: failed (${r.error})`);
      for (const p of r.problems ?? []) console.log(`  ${p.title}: ${p.reason}`);
    }
  }
  return ok ? 0 : 1;
}

async function list(storage: Storage, opts: WorksOptions, limit: number): Promise<number> {
  const works: ListedWork[] = [];
  let total = 0;
  do {
    const page = await listWorks(storage.engine(), { q: opts.query ?? "", offset: works.length });
    total = page.total;
    works.push(...page.works);
    if (page.works.length < WORKS_PER_PAGE) break;
  } while (works.length < Math.min(total, limit));
  works.splice(limit);
  if (opts.json) {
    console.log(JSON.stringify({ total, works }, null, 2));
    return 0;
  }
  for (const w of works) {
    const notes = [...(w.edited ? ["edited by you"] : []), ...(w.excerpt ? ["first part only"] : []), ...w.same_as.map((o) => `also stored as ${o.slug}`)];
    console.log(`${w.published ?? "no date"}  ${w.title}${notes.length > 0 ? ` (${notes.join("; ")})` : ""}\n  ${w.slug}`);
  }
  console.log(`${works.length} of ${total} works`);
  return 0;
}

const DONE: Record<AddedWork["status"], string> = { added: "Added", exists: "Already in the catalog, nothing new", updated: "Updated" };

export async function runWorks(opts: WorksOptions): Promise<number> {
  const limit = opts.limit === undefined ? WORKS_PER_PAGE : Number(opts.limit);
  const understood = opts.sub === "sync"
    || (opts.sub === "list" && Number.isSafeInteger(limit) && limit > 0)
    || (opts.sub === "add" && opts.target !== undefined)
    || (opts.sub === "refresh" && (opts.target !== undefined) !== (opts.all === true));
  if (!understood) {
    console.error(WORKS_USAGE);
    return 1;
  }
  const storage = new Storage(loadConfig(opts.configPath));
  return withStorage(storage, async () => {
    if (opts.sub === "list") return list(storage, opts, limit);
    if (opts.sub === "sync") return printFeeds(await syncPublishedWorks(storage), opts.json);
    if (opts.all) {
      if (opts.yes) return printFeeds(await syncPublishedWorks(storage, { full: true }), opts.json);
      const pages = (await countCatalog(storage.engine())).excerpts;
      const estimate = fullTextEstimateUsd(pages);
      if (opts.json) console.log(JSON.stringify({ ok: false, pages, estimate_usd: estimate }, null, 2));
      else if (pages === 0) console.log("Every work has its full text already.");
      else console.log(`${pages} pages hold only the first part of their text. Estimate for making the full texts searchable: $${estimate.toFixed(2)}. Run it again with --yes to do it.`);
      return 0;
    }
    try {
      const done = opts.sub === "add" ? await addWork(storage, opts.target!) : await refreshWork(storage, opts.target!);
      console.log(opts.json ? JSON.stringify({ ok: true, ...done }, null, 2) : `${DONE[done.status]}: ${done.title}\n  ${done.slug}`);
      return 0;
    } catch (e) {
      if (!(e instanceof AddressError || e instanceof FetchGuardError)) throw e;
      if (opts.json) console.log(JSON.stringify({ ok: false, error: e.message }, null, 2));
      else console.error(e.message);
      return 1;
    }
  });
}
