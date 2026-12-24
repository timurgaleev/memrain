/**
 * A catalog of the owner's own published works: for every feed in
 * `MEMRAIN_PUBLISHED_FEEDS` (RSS, Atom, a YouTube channel's video feed), one
 * page per work with its title, date, link and the summary the feed gives.
 *
 * No model call: the text is the feed's own. Pages have type `work`, which is
 * not among the types fact extraction reads, and are written as outside text
 * (neutralized, secrets redacted without keeping originals). A page the owner
 * edited is left as it is; a work that drops out of its feed keeps its page.
 *
 * Every fetch goes through net/guarded-fetch.ts (public addresses only, each
 * redirect checked, size and time capped).
 */
import { createHash } from "node:crypto";
import type { Storage } from "./storage.ts";
import { putPage } from "./pages.ts";
import { mirrorPage, type MirrorPageOptions } from "./page-index.ts";
import { htmlToText } from "./connectors/render.ts";
import { neutralizeOutsideText } from "./neutralize-outside-text.ts";
import { checkUrl, guardedFetch, type GuardedFetchOptions } from "./net/guarded-fetch.ts";
import { feedLabel, PUBLISHED_WORKS_DAEMON, publishedFeeds } from "./published-works-config.ts";

export { feedLabel };
import { registerDaemonHandler } from "./daemons/scheduler.ts";
import { andFolderSlug } from "./folder-access.ts";
import type { Engine } from "./engine/interface.ts";

export const WORKS_WRITER = "published-works";
export const WORK_PAGE_TYPE = "work";

const FEED_MAX_BYTES = 2 * 1024 * 1024;
const FEED_TIMEOUT_MS = 15_000;
const MAX_WORKS_PER_FEED = 200;
const MAX_TITLE_CHARS = 300;
const MAX_SUMMARY_CHARS = 2_000;
const FEED_ACCEPT = "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.1";

export interface Work {
  /** Stable identity: the entry's id or guid, else its link. */
  key: string;
  title: string;
  url: string | null;
  /** ISO date-time, when the feed gives a readable one. */
  published: string | null;
  summary: string;
}

export interface ParsedFeed {
  title: string | null;
  works: Work[];
}

// --------------------------------------------------------------- parsing
// A feed is a small, flat format: entries are found by scanning for their
// tags rather than by a full XML parser. Scans use indexOf, never a
// backtracking pattern over the document, so a hostile feed costs linear time.

const XML_ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|lt|gt|amp|quot|apos);/gi, (whole, name: string) => {
    if (name[0] !== "#") return XML_ENTITIES[name.toLowerCase()] ?? whole;
    const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : "";
  });
}

/** Text content of an element body: CDATA sections verbatim, the rest entity-decoded. */
function elementText(inner: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const start = inner.indexOf("<![CDATA[", from);
    if (start === -1) return out + decodeXml(inner.slice(from));
    const end = inner.indexOf("]]>", start + 9);
    out += decodeXml(inner.slice(from, start)) + inner.slice(start + 9, end === -1 ? inner.length : end);
    if (end === -1) return out;
    from = end + 3;
  }
}

/** Where an opening tag named `name` (case-insensitive, any attributes) starts, at or after `from`. */
function findOpen(lower: string, name: string, from: number): number {
  for (let at = lower.indexOf(`<${name}`, from); at !== -1; at = lower.indexOf(`<${name}`, at + 1)) {
    const next = lower[at + name.length + 1];
    if (next === ">" || next === "/" || next === " " || next === "\t" || next === "\n" || next === "\r") return at;
  }
  return -1;
}

interface Element {
  /** The opening tag, `<…>`. */
  tag: string;
  inner: string;
}

/** Every `name` element in `xml`, outermost scan, at most `limit`. */
function elements(xml: string, name: string, limit: number): Element[] {
  const lower = xml.toLowerCase();
  const out: Element[] = [];
  let from = 0;
  while (out.length < limit) {
    const open = findOpen(lower, name, from);
    if (open === -1) break;
    const tagEnd = lower.indexOf(">", open);
    if (tagEnd === -1) break;
    const tag = xml.slice(open, tagEnd + 1);
    if (tag.endsWith("/>")) {
      out.push({ tag, inner: "" });
      from = tagEnd + 1;
      continue;
    }
    const close = lower.indexOf(`</${name}`, tagEnd);
    if (close === -1) break;
    out.push({ tag, inner: xml.slice(tagEnd + 1, close) });
    from = close + name.length + 2;
  }
  return out;
}

function first(xml: string, names: readonly string[]): Element | null {
  for (const n of names) {
    const [el] = elements(xml, n, 1);
    if (el) return el;
  }
  return null;
}

function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i").exec(tag);
  return m ? decodeXml(m[2] ?? m[3] ?? "") : null;
}

function oneLine(text: string, max: number): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

/** An http(s) URL without credentials, or null. */
function safeUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    return checkUrl(raw.trim()).toString();
  } catch {
    return null;
  }
}

function entryLink(entry: string): string | null {
  for (const el of elements(entry, "link", 10)) {
    const href = attr(el.tag, "href");
    const rel = attr(el.tag, "rel");
    if (href !== null && (rel === null || rel === "alternate")) return safeUrl(href);
    if (href === null && el.inner.trim()) return safeUrl(elementText(el.inner));
  }
  return null;
}

function isoDate(raw: string | null): string | null {
  if (!raw) return null;
  const t = Date.parse(raw.trim());
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Parse RSS 2.0, RSS 1.0 or Atom. Throws when the text is none of them. */
export function parseFeed(xml: string): ParsedFeed {
  const lower = xml.slice(0, 4096).toLowerCase();
  const atom = lower.includes("<feed");
  if (!atom && !lower.includes("<rss") && !lower.includes("<rdf:rdf")) throw new Error("not an RSS or Atom feed");
  const entryName = atom ? "entry" : "item";
  const firstEntry = findOpen(xml.toLowerCase(), entryName, 0);
  const head = firstEntry === -1 ? xml : xml.slice(0, firstEntry);
  const feedTitle = first(head, ["title"]);
  const works: Work[] = [];
  for (const { inner } of elements(xml, entryName, MAX_WORKS_PER_FEED)) {
    const title = oneLine(htmlToText(elementText(first(inner, ["title"])?.inner ?? "")), MAX_TITLE_CHARS);
    const url = entryLink(inner);
    const id = oneLine(elementText(first(inner, ["id", "guid"])?.inner ?? ""), 500);
    const key = id || url;
    if (!key || (!title && !url)) continue;
    const summaryEl = first(inner, ["description", "summary", "media:description", "content:encoded", "content"]);
    const summary = htmlToText(elementText(summaryEl?.inner ?? "")).slice(0, MAX_SUMMARY_CHARS).trim();
    const published = isoDate(elementText(first(inner, ["pubdate", "published", "dc:date", "updated"])?.inner ?? ""));
    works.push({ key, title: title || url!, url, published, summary });
  }
  const title = feedTitle ? oneLine(htmlToText(elementText(feedTitle.inner)), MAX_TITLE_CHARS) || null : null;
  return { title, works };
}

// -------------------------------------------------------------- the pages

function kebab(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");
}

function workHash(feedUrl: string, work: Work): string {
  return createHash("sha256").update(`${feedUrl}\n${work.key}`).digest("hex").slice(0, 10);
}

/** `works/<title>-<hash of the feed and the work's key>`: the address a work seen for the first time gets. */
export function workSlug(feedUrl: string, work: Work): string {
  const words = kebab(work.title);
  return `works/${words ? `${words}-` : ""}${workHash(feedUrl, work)}`;
}

/** The page a work already has, whatever its title was then; its first one when an earlier version made more. */
async function pageOfWork(engine: Pick<Engine, "query">, feedUrl: string, work: Work): Promise<string | null> {
  const r = await engine.query<{ slug: string }>(
    // scope: operator-only the catalog this job writes, in the owner's default source
    `SELECT slug FROM pages
      WHERE source_id = 'default' AND type = $1 AND slug LIKE 'works/%' AND right(slug, 10) = $2
      ORDER BY deleted_at IS NOT NULL, created_at, slug LIMIT 1`,
    [WORK_PAGE_TYPE, workHash(feedUrl, work)],
  );
  return r.rows[0]?.slug ?? null;
}

/** A URL in a page: brackets encoded, so it cannot open a wikilink. */
function pageUrl(url: string): string {
  return url.replaceAll("[", "%5B").replaceAll("]", "%5D");
}

/** Outside text cannot open a wikilink or a markdown link to another page either. */
function defuse(text: string): string {
  return neutralizeOutsideText(text).replaceAll("[[", "[\\[").replaceAll("](", "]\\(");
}

export function renderWork(feedUrl: string, feedTitle: string | null, work: Work): string {
  const lines = [
    ...(work.published ? [`- Published: ${work.published.slice(0, 10)}`] : []),
    ...(work.url ? [`- Link: ${pageUrl(work.url)}`] : []),
    `- Feed: ${feedTitle ? `${defuse(feedTitle)} (${pageUrl(feedLabel(feedUrl))})` : pageUrl(feedLabel(feedUrl))}`,
  ];
  return `${lines.join("\n")}\n${work.summary ? `\n${defuse(work.summary)}\n` : ""}`;
}

// ---------------------------------------------------------------- sync

export interface FeedResult {
  /** The feed as `feedLabel` shows it. */
  feed: string;
  ok: boolean;
  works: number;
  written: number;
  unchanged: number;
  /** Pages the owner edited, left alone. */
  kept: number;
  error?: string;
}

export interface SyncDeps {
  feeds?: string[];
  /** Test seams for the fetch: name resolution and caps. */
  fetch?: Partial<Pick<GuardedFetchOptions, "lookup" | "timeoutMs" | "maxBytes">>;
  embedFn?: MirrorPageOptions["embedFn"];
}

/** Another run stored the work between this run's lookup and its write. */
class WorkStoredMeanwhile extends Error {
  constructor(readonly slug: string) {
    super(`the work was stored meanwhile as ${slug}`);
  }
}

async function syncWork(storage: Storage, feed: string, feedTitle: string | null, work: Work, r: FeedResult, deps: SyncDeps): Promise<void> {
  let slug = (await pageOfWork(storage.engine(), feed, work)) ?? workSlug(feed, work);
  const title = defuse(work.title);
  const body = renderWork(feed, feedTitle, work);
  const write = () => putPage(storage, {
    slug,
    type: WORK_PAGE_TYPE,
    allowAdHocType: true,
    title,
    markdown_body: body,
    written_by: WORKS_WRITER,
    onlyOverwriteWriter: WORKS_WRITER,
    source_id: "default",
    sealSecrets: false,
    outsideText: true,
    // One work, one page: the job and the command may read a feed at the same time, on either side of a title change.
    beforeWrite: async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`memrain:published-work:${workHash(feed, work)}`]);
      const stored = await pageOfWork(tx, feed, work);
      if (stored !== null && stored !== slug) throw new WorkStoredMeanwhile(stored);
    },
  });
  const put = await write().catch((e: unknown) => {
    if (!(e instanceof WorkStoredMeanwhile)) throw e;
    slug = e.slug;
    return write();
  });
  if (put.held) {
    r.kept++;
    return;
  }
  if (!put.changed && !put.created) {
    r.unchanged++;
    return;
  }
  r.written++;
  await mirrorPage(
    storage,
    { slug, title, markdown_body: put.outside_body ?? body, content_hash: put.content_hash, source_id: "default" },
    { remote: true, timingLabel: "published_works", ...(deps.embedFn ? { embedFn: deps.embedFn } : {}) },
  );
}

export async function syncPublishedWorks(storage: Storage, deps: SyncDeps = {}): Promise<FeedResult[]> {
  const results: FeedResult[] = [];
  for (const feed of deps.feeds ?? publishedFeeds()) {
    const r: FeedResult = { feed: feedLabel(feed), ok: false, works: 0, written: 0, unchanged: 0, kept: 0 };
    results.push(r);
    try {
      const res = await guardedFetch(feed, {
        maxBytes: FEED_MAX_BYTES,
        timeoutMs: FEED_TIMEOUT_MS,
        accept: FEED_ACCEPT,
        ...deps.fetch,
      });
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      const parsed = parseFeed(res.body.toString("utf8"));
      r.works = parsed.works.length;
      const failed: string[] = [];
      for (const work of parsed.works) {
        try {
          await syncWork(storage, feed, parsed.title, work, r, deps);
        } catch (e) {
          // One work that cannot be stored does not keep the rest of its feed out.
          failed.push(e instanceof Error ? e.message : String(e));
        }
      }
      if (failed.length > 0) throw new Error(`${failed.length} of ${parsed.works.length} works could not be stored: ${failed[0]}`);
      r.ok = true;
    } catch (e) {
      r.error = e instanceof Error ? e.message : String(e);
      console.warn(`[published-works] ${new URL(feed).host}: ${r.error}`);
    }
  }
  return results;
}

/** Accept the `published_works` kind in this process; serve calls this at boot. */
export function registerPublishedWorksDaemon(storage: Storage, opts: { env?: NodeJS.ProcessEnv } = {}): void {
  registerDaemonHandler(storage.engine(), PUBLISHED_WORKS_DAEMON, async () => {
    const results = await syncPublishedWorks(storage);
    if (results.length > 0 && results.every((r) => !r.ok)) throw new Error(`every feed failed: ${results[0]!.error}`);
    return {
      feeds: results.length,
      failed: results.filter((r) => !r.ok).length,
      errors: results.filter((r) => !r.ok).map((r) => ({ feed: r.feed, error: r.error ?? "failed" })),
      written: results.reduce((n, r) => n + r.written, 0),
    };
  }, opts.env ? { env: opts.env } : {});
}

/** Pages in the catalog now (the admin's Your publications card). */
export async function countWorks(engine: Engine): Promise<number> {
  // scope: operator-only the admin's catalog count; the works are written to the owner's default source
  const r = await engine.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM pages WHERE type = $1 AND deleted_at IS NULL${andFolderSlug("source_id", "slug")}`,
    [WORK_PAGE_TYPE],
  );
  return r.rows[0]?.n ?? 0;
}

/** The title and number of works a feed URL gives now, fetched through the same guard as a sync; nothing is written. */
export async function probeFeed(feed: string, fetchOpts: SyncDeps["fetch"] = {}): Promise<{ title: string | null; works: number }> {
  const res = await guardedFetch(feed, { maxBytes: FEED_MAX_BYTES, timeoutMs: FEED_TIMEOUT_MS, accept: FEED_ACCEPT, ...fetchOpts });
  if (res.status !== 200) throw new Error(`the address answered HTTP ${res.status}`);
  const parsed = parseFeed(res.body.toString("utf8"));
  return { title: parsed.title, works: parsed.works.length };
}
