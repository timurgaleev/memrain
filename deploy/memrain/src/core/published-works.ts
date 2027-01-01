/**
 * A catalog of somebody's own published works: for every feed in their list
 * (RSS, Atom, a YouTube channel's video feed; the owner's list is
 * `MEMRAIN_PUBLISHED_FEEDS`), one page per work with its title, date, link,
 * people, topics and text. A single article or video can be added by its link.
 *
 * A catalog belongs to one source (`space`), the main one unless the caller
 * names another: every lookup, page and purge mark here stays in it.
 *
 * No model call: the text is the feed's (or the page's) own. Pages have type
 * `work`, which is not among the types fact extraction reads, and are written
 * as outside text (neutralized, secrets redacted without keeping originals).
 * Notes the owner adds stay through every update; a page whose text they
 * changed is left as it is until they ask for the new version; a work that drops out of its feed keeps its page.
 *
 * One work, one page: a page is found by the feed entry it was made from, then
 * by the work's own video or address, and it keeps the address it has. Two
 * pages an earlier version made for one work are listed, never merged.
 *
 * A page an earlier version wrote holds an excerpt and stays as it is until
 * its entry changes or the owner asks for the full texts, so an update writes
 * and embeds nothing again by itself: the entry is compared as that version
 * read it.
 *
 * Two runs may read one feed at the same time. An answer asked for before the
 * page was last written by this job changes nothing, and neither does a feed
 * that was taken off the list while it was being read.
 *
 * Every fetch goes through net/guarded-fetch.ts (public addresses only, each
 * redirect checked, size and time capped).
 */
import type { Storage } from "./storage.ts";
import { PurgedContentError, putPage, VersionConflictError } from "./pages.ts";
import { mirrorPage, type MirrorPageOptions } from "./page-index.ts";
import { asStored } from "./cut-text.ts";
import { preservesOutsideText } from "./fence-carry.ts";
import { withoutOwnText } from "./own-text.ts";
import { syncWikilinksForPage } from "./links.ts";
import { normalizeTag } from "./tags.ts";
import { guardSecrets } from "./secret-scan.ts";
import { importEstimateUsd } from "./onboarding.ts";
import { contextualLlmEnabled } from "./search/contextual-llm.ts";
import { feedLabel, PUBLISHED_FEEDS_ENV, PUBLISHED_WORKS_DAEMON, publishedFeeds, withoutHash } from "./published-works-config.ts";
import { isOverlayProjected, legacyKey } from "./runtime-config.ts";
import { AddressError, fetchFeed, fetchPage, findFeed, typedAddress, type FetchSeams } from "./published-works-address.ts";
import { decodeBody, looksPrivate, MAX_TEXT_CHARS, parseEarlierFeed, parseFeed, readArticlePage, readVideoPage, youtubeVideoId, type PageSnapshot, type ParsedFeed, type Work } from "./published-works-parse.ts";
import { defuse, feedHash, knownPages, MAIN_SPACE, nameIn, onlyExcerpt, renderEarlierWork, renderWork, storedText, titleHash, urlKey, withoutLinks, workHash, workKeys, workSlug, workText, type KnownPages } from "./published-works-render.ts";
import { registerDaemonHandler } from "./daemons/scheduler.ts";
import { andFolderSlug } from "./folder-access.ts";
import type { Engine } from "./engine/interface.ts";

export { AddressError, feedLabel, parseFeed, renderWork, workSlug };
export type { ParsedFeed, Work };

export const WORKS_WRITER = "published-works";
export const WORK_PAGE_TYPE = "work";
const MAX_PROBLEMS = 20;
/** Room for a work's title and first lines, which are embedded with its text. */
const PAGE_HEAD_CHARS = 1000;
/** Entries without a feed get their page address from this name and the work's key. */
const BY_LINK = "link";

// ------------------------------------------------------------ the store

/** What a page knows of its work, under `published_work` in its truth. */
interface WorkMark {
  /** `yt:<video>`, `url:<hash of the address>` or `item:<entry>`. */
  key: string;
  /** The feed entry it was last written from. */
  entry: string;
  /** Hash of that feed's address; absent for a work added by its link. */
  feed?: string;
  /** The text is a whole one: the work's own page, or the full content its feed gave. */
  from?: "page" | "content";
  /** The title as written, so a changed one shows that somebody edited it. */
  title: string;
  published?: string;
}

interface CatalogRow {
  slug: string;
  type: string;
  title: string;
  deleted: boolean;
  /** The end of the page's address: the entry it was first made from. */
  hash: string;
  mark: WorkMark | null;
  key: string | null;
  /** The feed line of a page an earlier version wrote. */
  label: string | null;
}

interface Catalog {
  rows: CatalogRow[];
  purged: PurgedWorks;
}

/** What is left of the works purged on purpose. */
interface PurgedWorks {
  /** Entry hashes. */
  entries: Set<string>;
  works: Array<{ key: string; feed: string; title: string }>;
  /** Addresses without their hash, where a purge left nothing else of the work: one of an earlier version, or of a work without a link. */
  words: Set<string>;
}

const PURGED_WORK = /^work:([^:]*):([^:]*):([^:]*):(.+)$/;

/** What a purge records of the works among `slugs` of one source beside their text, so that no other feed or link brings one back. */
export async function purgedWorkMarks(tx: Pick<Engine, "query">, space: string, slugs: readonly string[]): Promise<Array<{ slug: string; mark: string }>> {
  return (await catalogRows(tx, space, { slugs })).flatMap((r) => r.key === null ? []
    : [{ slug: r.slug, mark: `work:${r.mark?.entry ?? r.hash}:${r.mark ? r.mark.feed ?? BY_LINK : ""}:${titleHash(r.title)}:${r.key}` }]);
}

/** Whether this work, which has no page, was purged on purpose; the rules are those of `pageOf`. */
function isPurged(purged: PurgedWorks, src: Source, slug: string, title: string): boolean {
  if (purged.entries.has(src.entry) || (src.was !== undefined && purged.entries.has(src.was.entry))) return true;
  if (purged.works.some((p) => p.key === src.key
    && (src.feed === null || p.title === titleHash(title) || (p.feed !== "" && p.feed !== feedHash(src.feed))))) return true;
  // shortcut: two works with one title of three words or more count as one here, until the older one is allowed again.
  const words = slug.slice(0, -10);
  return words.split("-").length > 3 && purged.words.has(words);
}

const markOf = (value: unknown): WorkMark | null =>
  value !== null && typeof value === "object" && typeof (value as WorkMark).key === "string" ? value as WorkMark : null;

/** One of a page's first lines, without its label. */
const headLine = (body: string, label: string): string | null =>
  new RegExp(`^- ${label}: (.+)$`, "m").exec(body.split("\n\n", 1)[0]!)?.[1] ?? null;

/** Where a page's feed line names the feed: `Title (label)` or the label alone. */
const labelOf = (line: string | null): string | null => line === null ? null : /\((https?:\/\/[^\s()]+)\)$/.exec(line)?.[1] ?? line;

function keyOfLink(link: string | null): string | null {
  try {
    return link === null ? null : urlKey(link);
  } catch {
    return null;
  }
}

/**
 * Every page a work may have, live ones first, then the oldest. `reader`: only
 * what the caller may see. A page whose text or data somebody replaced is
 * known by the last version this job wrote.
 */
async function catalogRows(engine: Pick<Engine, "query">, space: string, opts: { reader?: boolean; slugs?: readonly string[] } = {}): Promise<CatalogRow[]> {
  const r = await engine.query<{ slug: string; type: string; title: string | null; deleted: boolean; hash: string; mark: unknown; own_mark: unknown; head: string | null; own_head: string | null }>(
    // scope: operator-only the catalog this job writes, in the one source it is for
    `SELECT slug, type, title, deleted_at IS NOT NULL AS deleted, right(slug, 10) AS hash, compiled_truth->'published_work' AS mark, own_mark,
            CASE WHEN compiled_truth->'published_work' IS NULL THEN left(markdown_body, 4000) END AS head, own_head
       FROM pages
       LEFT JOIN LATERAL (SELECT v.compiled_truth_snapshot->'published_work' AS own_mark, left(v.body_snapshot, 4000) AS own_head FROM page_versions v
                           WHERE pages.compiled_truth->'published_work' IS NULL AND v.slug = pages.slug
                             AND v.written_by = $2 AND v.written_by_principal IS NULL AND v.body_snapshot <> ''
                           ORDER BY v.version_n DESC LIMIT 1) o ON TRUE
      WHERE source_id = $4 AND (type = $1 OR slug LIKE 'works/%') AND ($3::text[] IS NULL OR slug = ANY($3::text[]))${opts.reader ? andFolderSlug("source_id", "slug") : ""}
      ORDER BY deleted_at IS NOT NULL, created_at, slug`,
    [WORK_PAGE_TYPE, WORKS_WRITER, opts.slugs ?? null, space],
  );
  return r.rows.map((x) => {
    const mark = markOf(x.mark) ?? markOf(x.own_mark);
    const line = (label: string) => headLine(x.head ?? "", label) ?? headLine(x.own_head ?? "", label);
    return {
      slug: x.slug, type: x.type, title: x.title ?? "", deleted: x.deleted, hash: x.hash, mark,
      key: mark?.key ?? keyOfLink(line("Link")),
      label: mark ? null : labelOf(line("Feed")),
    };
  });
}

async function loadCatalog(engine: Pick<Engine, "query">, space: string): Promise<Catalog> {
  const rows = await catalogRows(engine, space);
  const gone = await engine.query<{ slug: string; marks: string[] | null }>(
    // scope: operator-only what is left of this catalog's pages purged on purpose
    `SELECT slug, array_agg(content_hash) FILTER (WHERE content_hash LIKE 'work:%') AS marks FROM page_purges
      WHERE source_id = $1 AND (slug LIKE 'works/%' OR content_hash LIKE 'work:%') GROUP BY slug`,
    [space],
  );
  const purged: PurgedWorks = { entries: new Set(), works: [], words: new Set() };
  for (const { slug, marks } of gone.rows) {
    purged.entries.add(slug.slice(-10));
    if (marks === null) purged.words.add(slug.slice(0, -10));
    for (const [, entry, feed, title, key] of (marks ?? []).flatMap((m) => [PURGED_WORK.exec(m) ?? []])) {
      if (key === undefined) continue;
      purged.entries.add(entry!);
      purged.works.push({ key, feed: feed!, title: title! });
    }
  }
  return { rows, purged };
}

interface StoredWork {
  slug: string;
  type: string;
  title: string;
  /** Without the notes somebody added below the work's text (own-text.ts): every write keeps those. */
  body: string;
  truth: Record<string, unknown>;
  mark: WorkMark | null;
  deleted: boolean;
  version: number;
  /** The newest version is this job's own. */
  ours: boolean;
  /** The newest text this job wrote, when somebody else wrote since; without notes too. */
  own: string | null;
  /** When this job last wrote it, in seconds. */
  written_at: number | null;
}

async function storedWorks(engine: Pick<Engine, "query">, space: string, slugs: readonly string[]): Promise<Map<string, StoredWork>> {
  if (slugs.length === 0) return new Map();
  const r = await engine.query<Omit<StoredWork, "mark" | "truth" | "title"> & { truth: unknown; title: string | null; own_mark: unknown }>(
    // scope: operator-only the pages of this job's own catalog, by the addresses it just read
    `SELECT p.slug, p.type, p.title, p.markdown_body AS body, p.compiled_truth AS truth, p.deleted_at IS NOT NULL AS deleted,
            v.version_n AS version, v.ours,
            o.own, o.own_mark, extract(epoch FROM CASE WHEN v.ours THEN v.written_at ELSE o.written_at END)::float8 AS written_at
       FROM pages p
       JOIN LATERAL (SELECT version_n, written_at, COALESCE(written_by = $2 AND written_by_principal IS NULL, FALSE) AS ours
                       FROM page_versions WHERE slug = p.slug ORDER BY version_n DESC LIMIT 1) v ON TRUE
       LEFT JOIN LATERAL (SELECT body_snapshot AS own, compiled_truth_snapshot->'published_work' AS own_mark, written_at FROM page_versions
                           WHERE NOT v.ours AND slug = p.slug AND written_by = $2 AND written_by_principal IS NULL AND body_snapshot <> ''
                           ORDER BY version_n DESC LIMIT 1) o ON TRUE
      WHERE p.source_id = $3 AND p.slug = ANY($1::text[])`,
    [[...slugs], WORKS_WRITER, space],
  );
  return new Map(r.rows.map(({ own_mark, ...x }) => {
    const truth = x.truth !== null && typeof x.truth === "object" && !Array.isArray(x.truth) ? x.truth as Record<string, unknown> : {};
    return [x.slug, { ...x, title: x.title ?? "", body: withoutOwnText(x.body), own: x.own === null ? null : withoutOwnText(x.own), version: Number(x.version), truth,
      // A save that sends the text alone leaves the rest of the page's data out: this job's own version still has it.
      mark: markOf(truth.published_work) ?? markOf(own_mark) }];
  }));
}

/**
 * Whether somebody changed the work's own words. Notes, facts, takes, tags and
 * links added to the page are not that: a write carries them over.
 */
function edited(s: StoredWork, title: string): boolean {
  if (s.ours) return false;
  if (s.own === null || !preservesOutsideText(s.own, s.body)) return true;
  // A save that leaves the title out stores none: that changes no title.
  return s.title !== "" && s.title !== (s.mark?.title ?? title);
}

// ---------------------------------------------------------- one work

export interface SyncDeps {
  /** The source whose catalog this is; the main one when absent. */
  space?: string;
  /** Every feed in the list of that space; the owner's setting when absent. */
  feeds?: string[];
  /** Write pages that still hold an earlier version's excerpt again, with the full text the feed gives. */
  full?: boolean;
  /** Asked in the transaction of every write; throws when the caller may not write any more. */
  guard?: (tx: Engine) => Promise<void>;
  /** Whether the list still names the feed, asked in the transaction of every write from it; the owner's setting when neither this nor `feeds` is given. */
  listed?: (tx: Engine, feed: string) => Promise<boolean>;
  fetch?: FetchSeams;
  embedFn?: MirrorPageOptions["embedFn"];
}

export interface Run {
  storage: Storage;
  space: string;
  deps: SyncDeps;
  catalog: Catalog;
  /** Hash and label of every feed in the list. */
  feeds: Map<string, string>;
  /** Pages this run has already settled. */
  claimed: Set<string>;
}

interface Source {
  /** The feed's address; null for a work added by its link. */
  feed: string | null;
  title: string | null;
  key: string;
  entry: string;
  pages: KnownPages;
  /** When its text was asked for. */
  readAt?: number | undefined;
  /** The same entry as an earlier version read it, and the page that version made of it. */
  was?: { entry: string; title: string; body: string } | undefined;
}

interface Settled {
  status: "created" | "written" | "unchanged" | "kept";
  slug: string;
}

/** Where an install has a model describe every passage it indexes, a long article would cost a call per passage: the catalog goes without. */
const NO_MODEL = (): Pick<MirrorPageOptions, "contextualLlmFn"> => (contextualLlmEnabled() ? { contextualLlmFn: async () => ({ text: "", modelId: "none" }) } : {});

/** Another run stored the work between this run's lookup and its write. */
class WorkStoredMeanwhile extends Error {}

class FeedRemoved extends AddressError {
  constructor() { super("This feed was taken off the list while it was being read."); }
}

/** Whether the owner's setting names the feed now, which another process may have changed. What the host set stays while this one runs. */
async function inSetting(tx: Engine, feed: string): Promise<boolean> {
  const names = [PUBLISHED_FEEDS_ENV, legacyKey(PUBLISHED_FEEDS_ENV)];
  if (names.some((n) => process.env[n] !== undefined && !isOverlayProjected(n))) return true;
  const rows = (await tx.query<{ key: string; value: string }>(`SELECT key, value FROM runtime_config WHERE key = ANY($1::text[]) FOR SHARE`, [names])).rows;
  return publishedFeeds({ [PUBLISHED_FEEDS_ENV]: names.flatMap((n) => rows.find((r) => r.key === n)?.value ?? [])[0] }).includes(feed);
}

const sameTitle = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * The page a work has: made from this entry, or of the same video or address;
 * live pages first. Two entries of one feed with one address and two titles
 * are two works (a show whose episodes all link to one page), and so are an
 * earlier version's pages: such a work goes by its entry.
 */
function pageOf(catalog: Catalog, src: Source, title: string): { row: CatalogRow | null; key: string } {
  let shared = false;
  for (const deleted of [false, true]) {
    const rows = catalog.rows.filter((r) => r.deleted === deleted);
    const made = rows.find((r) => r.mark?.entry === src.entry || r.hash === src.entry || (r.mark === null && r.hash === src.was?.entry));
    if (made) return { row: made, key: src.key };
    const same = rows.filter((r) => r.key === src.key);
    const row = same.find((r) => sameTitle(r.title, title)
      || (src.feed === null ? r.mark !== null || same.length === 1 : r.mark !== null && r.mark.feed !== feedHash(src.feed)));
    if (row) return { row, key: src.key };
    shared ||= same.some((r) => r.mark !== null);
  }
  return { row: null, key: shared ? `item:${src.entry}` : src.key };
}

/** Whether another feed in the list already writes this page. */
function ofAnotherFeed(run: Run, row: CatalogRow, src: Source): boolean {
  if (src.feed === null) return false;
  const mine = feedHash(src.feed);
  if (row.mark?.feed !== undefined) return row.mark.feed !== mine && run.feeds.has(row.mark.feed);
  if (row.mark !== null || row.hash === src.entry || row.hash === src.was?.entry || row.label === run.feeds.get(mine)) return false;
  return [...run.feeds.values()].includes(row.label ?? "");
}

const sameMark = (a: WorkMark | null, b: WorkMark): boolean =>
  a !== null && (["key", "entry", "feed", "from", "title", "published"] as const).every((k) => (a[k] ?? null) === (b[k] ?? null));

/** The tags a new page starts with: its kind and its topics. Later ones show in its text only, so a tag somebody removed stays away. */
function tagsFor(slug: string, work: Work): string[] {
  const all = [work.kind ?? "", ...(work.tags ?? [])].map(normalizeTag);
  return [...new Set(all)].filter((t) => t !== "" && t.length <= 60 && guardSecrets(t, `tag on page '${slug}'`).findings.length === 0);
}

/**
 * Bring one work's page up to date, or make it. `replace`: the owner asked for
 * the new version, whatever the page holds. `revive`: they asked for the work
 * itself, so a deleted page comes back.
 */
async function settleWork(run: Run, work: Work, from: Source, known: Map<string, StoredWork>, opts: { replace?: boolean; revive?: boolean; from?: "page" } = {}): Promise<Settled> {
  const engine = run.storage.engine();
  for (let attempt = 0; ; attempt++) {
    const { row, key } = pageOf(run.catalog, from, work.title);
    const src = { ...from, key };
    const slug = row?.slug ?? workSlug(nameIn(run.space, src.feed ?? BY_LINK), src.feed === null ? { key: src.key, title: work.title } : work);
    if (row === null && isPurged(run.catalog.purged, src, slug, work.title)) return { status: "kept", slug };
    const s = row === null ? null : known.get(slug) ?? (await storedWorks(engine, run.space, [slug])).get(slug) ?? null;
    if (row !== null && s === null) throw new Error(`page '${slug}' moved while it was being read`);
    const title = asStored(slug, defuse(work.title));
    const text = workText(work);
    const mark: WorkMark = {
      key: src.key, entry: src.entry, title,
      ...(src.feed !== null ? { feed: feedHash(src.feed) } : {}),
      ...(opts.from ? { from: opts.from } : work.whole ? { from: "content" } : {}),
      ...(work.published ? { published: work.published.slice(0, 10) } : {}),
    };
    let body = renderWork(src.feed, src.title, work, { pages: src.pages });
    if (s !== null) {
      if (run.claimed.has(slug)) return { status: "unchanged", slug };
      if (s.deleted && !opts.revive) return { status: "kept", slug };
      // Another run stored what it read after this one asked.
      if (src.readAt !== undefined && s.written_at !== null && s.written_at > src.readAt) return { status: "unchanged", slug };
      if (!s.deleted && !opts.replace) {
        if (ofAnotherFeed(run, row!, src)) return { status: "unchanged", slug };
        run.claimed.add(slug);
        if (s.type !== WORK_PAGE_TYPE || edited(s, title)) return { status: "kept", slug };
        // A page of an earlier version that its entry would still give is as it should be.
        if (s.mark === null && !run.deps.full && src.was !== undefined && s.title === asStored(slug, src.was.title)
          && preservesOutsideText(asStored(slug, src.was.body), s.body)) return { status: "unchanged", slug };
      }
      if (!s.deleted) {
        // Asked for the work's own text, the one this job wrote counts, not what somebody made of it.
        const held = s.mark === null ? "" : storedText(opts.replace ? s.own ?? s.body : s.body);
        const shorter = asStored(slug, text);
        // A whole text may have become shorter; a description beside one that is stored may only be a part of it.
        const described = mark.from === undefined && s.mark?.from !== undefined;
        const kept = onlyExcerpt(shorter, held, described) || (described && s.mark?.from === "page" && held.length > shorter.length);
        if (kept) {
          if (s.mark?.from) mark.from = s.mark.from;
          body = renderWork(src.feed, src.title, work, { pages: src.pages, text: held });
        }
      }
      // A page that appeared elsewhere is no change of the work: its links follow with the next one, or when somebody asks.
      const plain = opts.replace ? (b: string) => b : withoutLinks;
      if (!s.deleted && s.type === WORK_PAGE_TYPE && s.title === title && sameMark(s.mark, mark) && preservesOutsideText(plain(asStored(slug, body)), plain(s.body))) {
        return { status: "unchanged", slug };
      }
    }
    run.claimed.add(slug);
    try {
      const put = await putPage(run.storage, {
        slug,
        type: WORK_PAGE_TYPE,
        allowAdHocType: true,
        title,
        markdown_body: body,
        compiled_truth: { ...s?.truth, published_work: mark },
        written_by: WORKS_WRITER,
        source_id: run.space,
        sealSecrets: false,
        outsideText: true,
        keepOwnText: true,
        ...(opts.replace ? { takeImport: true } : {}),
        expectedVersion: s?.version ?? 0,
        beforeWrite: async (tx) => {
          await run.deps.guard?.(tx);
          if (src.feed !== null && run.deps.listed && !await run.deps.listed(tx, src.feed)) throw new FeedRemoved();
          if (s !== null) return;
          // One work, one page: the job and the command may read a feed at the same time, on either side of a title change.
          for (const name of [src.entry, src.key].sort()) await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`memrain:published-work:${nameIn(run.space, name)}`]);
          const stored = await tx.query(
            // scope: operator-only the catalog this job writes, in the one source it is for
            `SELECT 1 FROM pages
              WHERE source_id = $4 AND (type = $1 OR slug LIKE 'works/%')
                AND (right(slug, 10) = $2 OR compiled_truth->'published_work'->>'entry' = $2 OR compiled_truth->'published_work'->>'key' = $3) LIMIT 1`,
            [WORK_PAGE_TYPE, src.entry, src.key, run.space],
          );
          if (stored.rows.length > 0) throw new WorkStoredMeanwhile();
        },
        withinWrite: async (tx, r) => {
          if (r.held !== undefined || (s !== null && s.mark !== null)) return;
          await tx.query(
            `INSERT INTO tags (slug, tag, source_id) SELECT $1, t, $3 FROM unnest($2::text[]) AS t ON CONFLICT (slug, tag, source_id) DO NOTHING`,
            [slug, tagsFor(slug, work), run.space],
          );
        },
      });
      if (put.held) return { status: "kept", slug };
      if (!put.changed && !put.created) return { status: "unchanged", slug };
      if (row === null) run.catalog.rows.push({ slug, type: WORK_PAGE_TYPE, title, deleted: false, hash: slug.slice(-10), mark, key: src.key, label: null });
      const stored = put.outside_body ?? body;
      if (s !== null || stored.includes("[[")) await syncWikilinksForPage(run.storage, slug, stored, run.space);
      await mirrorPage(
        run.storage,
        { slug, title, markdown_body: stored, content_hash: put.content_hash, source_id: run.space },
        { remote: true, timingLabel: "published_works", ...NO_MODEL(), ...(run.deps.embedFn ? { embedFn: run.deps.embedFn } : {}) },
      );
      return { status: s === null ? "created" : "written", slug };
    } catch (e) {
      // The text of a page purged on purpose does not come back by itself.
      if (e instanceof PurgedContentError && !opts.revive) return { status: "kept", slug };
      if (attempt >= 2 || !(e instanceof WorkStoredMeanwhile || e instanceof VersionConflictError)) throw e;
      run.claimed.delete(slug);
      known.delete(slug);
      run.catalog = await loadCatalog(engine, run.space);
    }
  }
}

// ---------------------------------------------------------------- sync

export interface FeedResult {
  /** The feed as `feedLabel` shows it. */
  feed: string;
  ok: boolean;
  works: number;
  written: number;
  unchanged: number;
  /** Pages the owner edited, retyped or deleted, left alone. */
  kept: number;
  error?: string;
  /** Works that could not be stored, with the reason; at most 20. */
  problems?: Array<{ title: string; reason: string }>;
}

const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 300);

const clock = async (engine: Pick<Engine, "query">): Promise<number> =>
  (await engine.query<{ at: number }>(`SELECT extract(epoch FROM clock_timestamp())::float8 AS at`)).rows[0]!.at;

/** A feed as it is now, fetched through the guard. */
export async function readFeed(engine: Pick<Engine, "query">, feed: string, seams?: FetchSeams): Promise<ParsedFeed> {
  const readAt = await clock(engine);
  const res = await fetchFeed(feed, seams);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  return { ...parseFeed(decodeBody(res.body, res.contentType), feed), earlier: () => parseEarlierFeed(res.body), readAt };
}

/** Each work of a feed as an earlier version read it: the entry of the same id, else the one in its place. That version wrote to the main space only. */
function earlierWorks(run: Run, feed: string, parsed: ParsedFeed): Map<Work, Source["was"]> {
  if (run.space !== MAIN_SPACE || parsed.earlier === undefined || (run.catalog.purged.entries.size === 0 && run.catalog.rows.every((r) => r.mark !== null))) return new Map();
  const was = parsed.earlier();
  const byKey = new Map(was.works.map((w) => [w.key, w]));
  return new Map(parsed.works.map((w, i) => {
    const e = byKey.get(w.key) ?? (was.works.length === parsed.works.length ? was.works[i] : undefined);
    return [w, e && { entry: workHash(feed, e), title: defuse(e.title), body: renderEarlierWork(feed, was.title, e) }];
  }));
}

const newRun = async (storage: Storage, deps: SyncDeps, feeds: readonly string[], space = deps.space ?? MAIN_SPACE): Promise<Run> => ({
  storage, space,
  deps: deps.listed || deps.feeds ? deps : { ...deps, listed: inSetting },
  catalog: await loadCatalog(storage.engine(), space),
  feeds: new Map(feeds.map((f) => [feedHash(f), feedLabel(f)])),
  claimed: new Set(),
});

/** The catalog a run over `feeds` works on, loaded once something was read for it. */
export function openRun(storage: Storage, deps: SyncDeps, feeds: readonly string[]): () => Promise<Run> {
  let run: Run | undefined;
  return async () => (run ??= await newRun(storage, deps, feeds));
}

/** Bring one feed's works into the catalog `open` gives. What goes wrong is in the result. */
export async function syncFeed(feed: string, read: () => Promise<ParsedFeed>, open: () => Promise<Run>): Promise<FeedResult> {
  const r: FeedResult = { feed: feedLabel(feed), ok: false, works: 0, written: 0, unchanged: 0, kept: 0 };
  try {
    const parsed = await read();
    r.works = parsed.works.length;
    const run = await open();
    const engine = run.storage.engine();
    const address = nameIn(run.space, feed);
    const keys = workKeys(address, parsed);
    const pages = await knownPages(engine, parsed.works, run.space);
    const was = earlierWorks(run, feed, parsed);
    const sources = new Map(parsed.works.map((w): [Work, Source] => [w, { feed, title: parsed.title, key: keys.get(w)!, entry: workHash(address, w), pages, readAt: parsed.readAt, was: was.get(w) }]));
    const slugs = [...sources].flatMap(([w, src]) => pageOf(run.catalog, src, w.title).row?.slug ?? []);
    const known = await storedWorks(engine, run.space, [...new Set(slugs)]);
    const problems: Array<{ title: string; reason: string }> = [];
    for (const [work, src] of sources) {
      try {
        const { status } = await settleWork(run, work, src, known);
        r[status === "created" ? "written" : status]++;
      } catch (e) {
        if (e instanceof FeedRemoved) throw e;
        // One work that cannot be stored does not keep the rest of its feed out.
        problems.push({ title: work.title, reason: reasonOf(e) });
      }
    }
    if (problems.length > 0) {
      r.problems = problems.slice(0, MAX_PROBLEMS);
      throw new Error(`${problems.length} of ${parsed.works.length} works could not be stored: ${problems[0]!.reason}`);
    }
    r.ok = true;
  } catch (e) {
    r.error = reasonOf(e);
  }
  return r;
}

export async function syncPublishedWorks(storage: Storage, deps: SyncDeps = {}): Promise<FeedResult[]> {
  const results: FeedResult[] = [];
  const feeds = deps.feeds ?? publishedFeeds();
  const open = openRun(storage, deps, feeds);
  for (const feed of feeds) {
    const r = await syncFeed(feed, () => readFeed(storage.engine(), feed, deps.fetch), open);
    if (!r.ok) console.warn(`[published-works] ${new URL(feed).host}: ${r.error}`);
    results.push(r);
  }
  return results;
}

/** Accept the `published_works` kind in this process; serve calls this at boot. `sync`: what one run reads, the owner's list when absent. */
export function registerPublishedWorksDaemon(storage: Storage, opts: { env?: NodeJS.ProcessEnv; sync?: (storage: Storage) => Promise<FeedResult[]> } = {}): void {
  registerDaemonHandler(storage.engine(), PUBLISHED_WORKS_DAEMON, async () => {
    const results = await (opts.sync ?? syncPublishedWorks)(storage);
    if (results.length > 0 && results.every((r) => !r.ok)) throw new Error(`every feed failed: ${results[0]!.error}`);
    return {
      feeds: results.length,
      failed: results.filter((r) => !r.ok).length,
      errors: results.filter((r) => !r.ok).map((r) => ({ feed: r.feed, error: r.error ?? "failed", ...(r.problems ? { problems: r.problems } : {}) })),
      written: results.reduce((n, r) => n + r.written, 0),
    };
  }, opts.env ? { env: opts.env } : {});
}

// ----------------------------------------------- one link, one refresh

const PRIVATE_LINK = "That address looks like one made for you alone: it carries a key. Enter the public address of the work.";

/** One article's or video's page, read through the guard. */
async function readLink(url: URL, seams: FetchSeams | undefined): Promise<PageSnapshot> {
  const video = youtubeVideoId(url.toString());
  const res = await fetchPage(video ? `https://www.youtube.com/watch?v=${video}` : url.toString(), seams);
  if (res.status !== 200) throw new AddressError(`The address answered HTTP ${res.status}.`);
  const html = decodeBody(res.body, res.contentType);
  if (video) {
    const page = readVideoPage(html, video);
    if (page.refusal !== null) throw new AddressError(page.refusal);
    return page;
  }
  let feed = true;
  try {
    parseFeed(html);
  } catch {
    feed = false;
  }
  if (feed) throw new AddressError("That is a feed, not one article. Add it to your feeds instead.");
  if (!/html/i.test(res.contentType) && !/<html[\s>]/i.test(html.slice(0, 4096))) throw new AddressError("That address is not a web page.");
  if (looksPrivate(res.url)) throw new AddressError(PRIVATE_LINK);
  return readArticlePage(html, res.url);
}

export interface AddedWork {
  /** `exists`: the work is in the catalog already, and its page was left as it is. */
  status: "added" | "exists" | "updated";
  slug: string;
  title: string;
}

/** Put one article or video into the catalog by its link. */
export async function addWork(storage: Storage, raw: string, deps: SyncDeps = {}): Promise<AddedWork> {
  const url = typedAddress(raw);
  if (looksPrivate(url.toString())) throw new AddressError(PRIVATE_LINK);
  const page = await readLink(url, deps.fetch);
  const key = urlKey(page.url!);
  if (key === null) throw new AddressError("That is a site's front page. Enter the address of one article or video, or add the site to your feeds.");
  const run = await newRun(storage, deps, deps.feeds ?? publishedFeeds());
  const src: Source = { feed: null, title: page.site, key, entry: workHash(nameIn(run.space, BY_LINK), { key }), pages: await knownPages(storage.engine(), [page], run.space) };
  const { row } = pageOf(run.catalog, src, page.title);
  if (row !== null && !row.deleted) return { status: "exists", slug: row.slug, title: row.title };
  const done = await settleWork(run, page, src, new Map(), { revive: true, from: "page" }).catch((e: unknown): Settled => {
    if (e instanceof PurgedContentError) return { status: "kept", slug: row?.slug ?? "" };
    throw e;
  });
  if (done.status === "kept") throw new AddressError("This work was deleted for good. Let its page in again under Deleted for good, then add it.");
  return { status: done.status === "unchanged" ? "exists" : "added", slug: done.slug, title: page.title };
}

/** Take a work's newest version, also over the owner's own edits: what they wrote stays below it as a note. */
export async function refreshWork(storage: Storage, slug: string, deps: SyncDeps = {}): Promise<AddedWork> {
  const feeds = deps.feeds ?? publishedFeeds();
  const run = await newRun(storage, { ...deps, full: true }, feeds);
  const row = run.catalog.rows.find((r) => r.slug === slug && !r.deleted && r.type === WORK_PAGE_TYPE);
  const s = row ? (await storedWorks(storage.engine(), run.space, [slug])).get(slug) : undefined;
  if (!row || !s) throw new AddressError("That page is not in the catalog of your publications.");
  const known = new Map([[slug, s]]);
  const answer = (done: Settled, title: string): AddedWork => {
    if (done.status === "kept") throw new AddressError("The page holds a table that cannot be read, so its text was not replaced. Repair or remove the table first.");
    return { status: done.status === "unchanged" ? "exists" : "updated", slug: done.slug, title };
  };
  if (row.mark !== null && row.mark.feed === undefined) {
    const link = headLine(s.body, "Link") ?? headLine(s.own ?? "", "Link");
    if (link === null) throw new AddressError("The page does not say where the work is. Add the work again by its link.");
    const readAt = await clock(storage.engine());
    const page = await readLink(typedAddress(link), deps.fetch);
    const src: Source = { feed: null, title: page.site, key: row.mark.key, entry: row.mark.entry, readAt, pages: await knownPages(storage.engine(), [page], run.space) };
    return answer(await settleWork(run, page, src, known, { replace: true, from: "page" }), page.title);
  }
  for (const feed of feeds.filter((f) => (row.mark ? row.mark.feed === feedHash(f) : row.label === feedLabel(f)))) {
    const parsed = await readFeed(storage.engine(), feed, deps.fetch).catch((e: unknown) => { throw new AddressError(`Its feed could not be read: ${reasonOf(e)}.`); });
    const address = nameIn(run.space, feed);
    const keys = workKeys(address, parsed);
    const isThis = (w: Work, entry: string) => entry === row.mark?.entry || entry === row.hash || keys.get(w) === row.key;
    const work = parsed.works.find((w) => isThis(w, workHash(address, w)));
    if (!work) continue;
    const src: Source = { feed, title: parsed.title, key: keys.get(work)!, entry: workHash(address, work), readAt: parsed.readAt, pages: await knownPages(storage.engine(), [work], run.space) };
    const catalog = { ...run.catalog, rows: [row] };
    // Another work may stand at this address by now: that is no newer version of this one.
    if (pageOf(catalog, src, work.title).row === null) continue;
    return answer(await settleWork({ ...run, catalog }, work, src, known, { replace: true }), work.title);
  }
  throw new AddressError("No feed in your list names this work any more, so there is no newer version to take.");
}

// ------------------------------------------------------------ the list

/** Pages in the catalog now, and how many of them an earlier version wrote with an excerpt only. */
export async function countCatalog(engine: Engine, space: string = MAIN_SPACE): Promise<{ works: number; excerpts: number }> {
  const r = await engine.query<{ works: number; excerpts: number }>(
    // scope: operator-only the count of one source's catalog, which the caller may read
    `SELECT count(*)::int AS works, (count(*) FILTER (WHERE compiled_truth->'published_work' IS NULL))::int AS excerpts
       FROM pages WHERE source_id = $2 AND type = $1 AND deleted_at IS NULL${andFolderSlug("source_id", "slug")}`,
    [WORK_PAGE_TYPE, space],
  );
  return r.rows[0] ?? { works: 0, excerpts: 0 };
}

export const countWorks = async (engine: Engine, space?: string): Promise<number> => (await countCatalog(engine, space)).works;

/** About what embedding the full text of `works` pages costs, were each as long as a text may be. */
export const fullTextEstimateUsd = (works: number): number => importEstimateUsd(MAX_TEXT_CHARS) * works;

export interface ListedWork {
  slug: string;
  title: string;
  published: string | null;
  kind: string | null;
  link: string | null;
  /** The feed's or site's name with its label. */
  feed: string | null;
  /** Written by an earlier version: only the first part of the text is stored. */
  excerpt: boolean;
  /** The owner changed the text or title, so a sync leaves the page alone. */
  edited: boolean;
  /** Other pages of the same work. */
  same_as: Array<{ slug: string; title: string }>;
}

export const WORKS_PER_PAGE = 50;

function bucket(rows: readonly CatalogRow[], by: (r: CatalogRow) => string): Map<string, CatalogRow[]> {
  const out = new Map<string, CatalogRow[]>();
  for (const r of rows) {
    const group = out.get(by(r));
    if (group) group.push(r);
    else out.set(by(r), [r]);
  }
  return out;
}

/** Other live pages of the same work, by page. Two old pages count only with one title too: a feed may give every entry one link. */
function repeats(rows: readonly CatalogRow[]): Map<string, CatalogRow[]> {
  const byKey = bucket(rows.filter((r) => !r.deleted && r.type === WORK_PAGE_TYPE && r.key !== null), (r) => r.key!);
  const out = new Map<string, CatalogRow[]>();
  for (const group of byKey.values()) {
    const marked = group.filter((r) => r.mark);
    const byTitle = bucket(group, (r) => r.title.toLowerCase());
    for (const a of group) {
      const others = [...new Set([...(a.mark ? marked : []), ...byTitle.get(a.title.toLowerCase())!])].filter((b) => b !== a);
      if (others.length > 0) out.set(a.slug, others);
    }
  }
  return out;
}

/** The catalog, newest first, 50 at a time. `repeated`: only works stored more than once. */
export async function listWorks(engine: Engine, opts: { space?: string; q?: string; offset?: number; repeated?: boolean } = {}): Promise<{ total: number; repeated: number; works: ListedWork[] }> {
  const space = opts.space ?? MAIN_SPACE;
  const same = repeats(await catalogRows(engine, space, { reader: true }));
  const params: unknown[] = [WORK_PAGE_TYPE, space];
  let where = "";
  const q = (opts.q ?? "").trim().slice(0, 200);
  if (q !== "") {
    params.push(`%${q.replace(/[\\%_]/g, "\\$&")}%`);
    where += ` AND (title ILIKE $${params.length} OR split_part(markdown_body, E'\\n\\n', 1) ILIKE $${params.length})`;
  }
  if (opts.repeated) {
    params.push([...same.keys()]);
    where += ` AND slug = ANY($${params.length}::text[])`;
  }
  params.push(WORKS_PER_PAGE, Math.max(0, Math.trunc(opts.offset ?? 0)));
  const r = await engine.query<{ slug: string; total: number }>(
    // scope: operator-only the list of one source's catalog, which the caller may read
    `SELECT slug, count(*) OVER ()::int AS total FROM pages
      WHERE source_id = $2 AND type = $1 AND deleted_at IS NULL${where}${andFolderSlug("source_id", "slug")}
      ORDER BY CASE WHEN compiled_truth->'published_work' IS NULL THEN substring(left(markdown_body, 40) from '^- Published: ([0-9-]{10})')
                    ELSE compiled_truth->'published_work'->>'published' END DESC NULLS LAST, slug
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  const stored = await storedWorks(engine, space, r.rows.map((x) => x.slug));
  return {
    total: r.rows[0]?.total ?? 0,
    repeated: same.size,
    works: r.rows.flatMap(({ slug }) => {
      const s = stored.get(slug);
      if (!s) return [];
      // The first lines of a page somebody rewrote say nothing; the job's own text still does.
      const head = headLine(s.body, "Link") === null && s.own !== null ? s.own : s.body;
      return [{
        slug,
        title: s.title,
        published: s.mark?.published ?? headLine(head, "Published"),
        kind: headLine(head, "Kind"),
        link: headLine(head, "Link"),
        feed: headLine(head, "Feed") ?? headLine(head, "Site"),
        excerpt: s.mark === null,
        edited: edited(s, s.title),
        same_as: (same.get(slug) ?? []).map((o) => ({ slug: o.slug, title: o.title })),
      }];
    }),
  };
}

/** The feed an address leads to, its title, number of works and about what embedding them as they are now costs, fetched through the same guard as a sync; nothing is written. */
export async function probeFeed(raw: string, seams: FetchSeams = {}): Promise<{ feed: string; title: string | null; works: number; estimate_usd: number }> {
  const { feed, parsed } = await findFeed(raw, seams);
  return { feed: withoutHash(feed), title: parsed.title, works: parsed.works.length, estimate_usd: parsed.works.reduce((usd, w) => usd + importEstimateUsd(workText(w).length + PAGE_HEAD_CHARS), 0) };
}
