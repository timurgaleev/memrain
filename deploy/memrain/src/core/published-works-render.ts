/**
 * A published work as a page: what makes two entries the same work, the page's
 * address, its text, and the pages its author, guests and topics have. No
 * network; the one query is the lookup of those pages.
 */
import { createHash } from "node:crypto";
import { neutralizeOutsideText } from "./neutralize-outside-text.ts";
import { outsideTables } from "./fence-carry.ts";
import { feedLabel } from "./published-works-config.ts";
import { youtubeVideoId, type ParsedFeed, type Work } from "./published-works-parse.ts";
import { normalizeAlias } from "./page-aliases.ts";
import { isUsablePhrase } from "./gazetteer.ts";
import type { Engine } from "./engine/interface.ts";

// ------------------------------------------------------------- identity

/** Parameters that say where a reader came from. `s` stays: on many blogs it is the post. */
const TRACKING = new Set(["ref", "fbclid", "gclid", "mc_cid", "mc_eid", "si", "feature", "pp"]);

/** The address two links to one page share: no tracking, one scheme, no trailing slash. */
export function cleanUrl(raw: string): string {
  const u = new URL(raw);
  for (const key of [...u.searchParams.keys()]) {
    if (TRACKING.has(key.toLowerCase()) || key.toLowerCase().startsWith("utm_")) u.searchParams.delete(key);
  }
  u.searchParams.sort();
  // A hash that routes ("#/post", "#!post") names the page; any other one names a place on it.
  const hash = /^#[!/]/.test(u.hash) ? u.hash : "";
  const query = u.searchParams.toString();
  return `https://${u.host.replace(/^www\./, "")}${u.pathname.replace(/(?<!\/)\/+$/, "")}${query ? `?${query}` : ""}${hash}`;
}

const shortHash = (text: string, length: number): string => createHash("sha256").update(text).digest("hex").slice(0, length);

/** A title as what is left of a purged work keeps it, in any case. */
export const titleHash = (title: string): string => shortHash(title.toLowerCase(), 16);

export const feedHash = (feedUrl: string): string => shortHash(feedUrl, 16);

/** The space every address was made in before other ones had works: its names stay as they are. */
export const MAIN_SPACE = "default";

/** A name as one space knows it: two people with one feed have a page each, and page addresses are shared by the whole brain. */
export const nameIn = (space: string, name: string): string => (space === MAIN_SPACE ? name : `${space}\n${name}`);

export function workHash(feedUrl: string, work: Pick<Work, "key">): string {
  return shortHash(`${feedUrl}\n${work.key}`, 10);
}

/** The key of an address; null for a site's front page, which is no work of its own. */
export function urlKey(url: string): string | null {
  const video = youtubeVideoId(url);
  if (video) return `yt:${video}`;
  const clean = cleanUrl(url);
  return new URL(clean).pathname === "/" && !/[?#]/.test(clean) ? null : `url:${shortHash(clean, 16)}`;
}

/**
 * What a work is known by wherever it is listed: its video, else its own
 * address, else the entry itself. An address several entries of the feed
 * share, or the show's own page, says nothing about one of them.
 */
export function workKeys(feedUrl: string, feed: ParsedFeed): Map<Work, string> {
  const keys = new Map(feed.works.map((w) => [w, w.url === null ? null : urlKey(w.url)]));
  const times = new Map<string, number>();
  for (const k of keys.values()) if (k !== null) times.set(k, (times.get(k) ?? 0) + 1);
  const home = feed.home === null ? null : urlKey(feed.home);
  return new Map([...keys].map(([w, k]) => [w, k === null || k === home || times.get(k)! > 1 ? `item:${workHash(feedUrl, w)}` : k]));
}

function kebab(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60).replace(/-$/, "");
}

/** `works/<title>-<hash of the feed and the work's key>`: the address a work seen for the first time gets. */
export function workSlug(feedUrl: string, work: Pick<Work, "key" | "title">): string {
  const words = kebab(work.title);
  return `works/${words ? `${words}-` : ""}${workHash(feedUrl, work)}`;
}

// ------------------------------------------------------------- the text

/** A URL in a page: brackets encoded, so it cannot open a wikilink. */
function pageUrl(url: string): string {
  return url.replaceAll("[", "%5B").replaceAll("]", "%5D");
}

/** Outside text cannot open a wikilink or a markdown link to another page either. */
export function defuse(text: string): string {
  return neutralizeOutsideText(text).replaceAll("[[", "[\\[").replaceAll("](", "]\\(");
}

const feedLine = (feedUrl: string, feedTitle: string | null): string =>
  `- Feed: ${feedTitle ? `${defuse(feedTitle)} (${pageUrl(feedLabel(feedUrl))})` : pageUrl(feedLabel(feedUrl))}`;

/** The page a release before 2027 wrote for an entry as it read it (parseEarlierFeed), byte for byte: a page that still holds it is left as it is. */
export function renderEarlierWork(feedUrl: string, feedTitle: string | null, work: Work): string {
  const lines = [
    ...(work.published ? [`- Published: ${work.published.slice(0, 10)}`] : []),
    ...(work.url ? [`- Link: ${pageUrl(work.url)}`] : []),
    feedLine(feedUrl, feedTitle),
  ];
  return `${lines.join("\n")}\n${work.summary ? `\n${defuse(work.summary)}\n` : ""}`;
}

export const CUT_NOTE = "_Only the first part of this text is stored; the rest is at the link above._";

/** A work's text as its page holds it. */
export function workText(work: Work): string {
  const text = defuse(work.text ?? work.summary);
  return work.cut ? `${text}\n\n${CUT_NOTE}` : text;
}

/** The text of a stored work page, below its first lines and without Memrain's own tables. */
export function storedText(body: string): string {
  const own = outsideTables(body) ?? body;
  const at = own.indexOf("\n\n");
  return at === -1 ? "" : own.slice(at + 2).trim();
}

const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * Whether `next` is only a part of `stored` (or nothing): an excerpt never
 * replaces the whole text. Words that are all in `stored` may also be a
 * correction that takes some out, so it must end as an excerpt does, or be a
 * description (`described`) where the stored text was the full one.
 */
export function onlyExcerpt(next: string, stored: string, described = false): boolean {
  if (next === "") return stored !== "";
  if (next.length >= stored.length) return false;
  // What ends an excerpt: "…", "[...]", "Read more", "Continue reading <title>".
  const all = flat(next);
  const probe = all.replace(/ ?(?:\[?(?:…|\.\.\.)\]?|read more|continue reading).{0,200}$/i, "");
  return (described || probe !== all) && probe.length >= 20 && flat(stored).includes(probe);
}

/** A work's page with the names in its first lines as plain words: which of them have a page is the brain's news, not the feed's. */
export function withoutLinks(body: string): string {
  const at = body.indexOf("\n\n");
  const head = at === -1 ? body : body.slice(0, at);
  return head.replace(/^- Mentions: .*\n/m, "").replace(/\[\[[^[\]|]+\|([^[\]]*)\]\]/g, "$1") + body.slice(head.length);
}

// ---------------------------------------------------- people and topics

const KIND_NAMES = { article: "Article", podcast: "Podcast episode", video: "Video" } as const;
const NAME_TYPES = ["person", "company"];
const TOPIC_TYPES = ["concept", "company", "project", "book"];
/** Two to four words of a title may be somebody's full name; one word is never enough. */
const TITLE_WORDS = 40;

function titlePhrases(title: string): string[] {
  const words = (title.match(/[\p{L}\p{M}\p{N}'’.-]+/gu) ?? []).slice(0, TITLE_WORDS).map((w) => /[^.'’-](?:.*[^.'’-])?/u.exec(w)?.[0] ?? "");
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    for (let n = 2; n <= 4 && i + n <= words.length; n++) out.push(words.slice(i, i + n).join(" "));
  }
  return out;
}

export interface KnownPages {
  /** The one person or company page of that name; null when there is none or more than one. */
  name(text: string): string | null;
  topic(text: string): string | null;
  /** People with a page whose full name stands in the title. */
  inTitle(title: string): Array<{ name: string; slug: string }>;
}

export const NO_PAGES: KnownPages = { name: () => null, topic: () => null, inTitle: () => [] };

/**
 * The pages the bylines, tags and titles of these works name, in one query. A
 * name counts only when it is exactly the title or an alias of one page. A
 * page under a folder rule is left out: everybody who reads the work would
 * learn that it exists.
 */
export async function knownPages(engine: Pick<Engine, "query">, works: readonly Work[], space: string = MAIN_SPACE): Promise<KnownPages> {
  const names = new Set<string>();
  for (const w of works) {
    for (const n of [...(w.authors ?? []), ...(w.guests ?? []), ...(w.tags ?? []), ...titlePhrases(w.title)]) {
      const norm = normalizeAlias(n);
      if (isUsablePhrase(norm)) names.add(norm);
    }
  }
  if (names.size === 0) return NO_PAGES;
  const r = await engine.query<{ name: string; slug: string; type: string }>(
    // scope: operator-only the works are written to one source and link only to pages of it
    `SELECT n.name, p.slug, p.type
       FROM (SELECT lower(title) AS name, slug FROM pages WHERE lower(title) = ANY($1::text[])
             UNION SELECT alias_norm, slug FROM page_aliases WHERE alias_norm = ANY($1::text[])) n
       JOIN pages p ON p.slug = n.slug
      WHERE p.source_id = $3 AND p.deleted_at IS NULL AND p.type = ANY($2::text[])
        AND NOT ((SELECT memrain_folder_rules_active()) AND memrain_slug_denied(p.source_id, p.slug, '{}'::text[]))`,
    [[...names], [...new Set([...NAME_TYPES, ...TOPIC_TYPES])], space],
  );
  const only = (text: string, types: readonly string[]): string | null => {
    const norm = normalizeAlias(text);
    const slugs = new Set(r.rows.filter((x) => x.name === norm && types.includes(x.type)).map((x) => x.slug));
    return slugs.size === 1 ? [...slugs][0]! : null;
  };
  return {
    name: (text) => only(text, NAME_TYPES),
    topic: (text) => only(text, TOPIC_TYPES),
    inTitle: (title) => titlePhrases(title).flatMap((name) => {
      const slug = only(name, ["person"]);
      return slug ? [{ name, slug }] : [];
    }),
  };
}

/** A name in a list: its page when it has one, else the words. */
function named(name: string, slug: string | null): string {
  const shown = defuse(name);
  return slug === null ? shown : `[[${slug}|${shown.replace(/[[\]|]/g, " ").trim()}]]`;
}

/** The page of a work. `from` names the site of a work added by its link; a feed's work has its feed instead. */
export function renderWork(
  feedUrl: string | null,
  feedTitle: string | null,
  work: Work,
  opts: { pages?: KnownPages; text?: string } = {},
): string {
  const pages = opts.pages ?? NO_PAGES;
  const people = [...(work.authors ?? []), ...(work.guests ?? [])].map((n) => pages.name(n));
  const mentioned = pages.inTitle(work.title).filter((m, i, all) => !people.includes(m.slug) && all.findIndex((x) => x.slug === m.slug) === i);
  const list = (label: string, names: string[]) => (names.length > 0 ? [`- ${label}: ${names.join(", ")}`] : []);
  const lines = [
    ...(work.published ? [`- Published: ${work.published.slice(0, 10)}`] : []),
    ...(work.kind ? [`- Kind: ${KIND_NAMES[work.kind]}${work.duration ? `, ${work.duration}` : ""}`] : []),
    ...list("By", (work.authors ?? []).map((n) => named(n, pages.name(n)))),
    ...list("With", (work.guests ?? []).map((n) => named(n, pages.name(n)))),
    ...list("Mentions", mentioned.map((m) => named(m.name, m.slug))),
    ...list("Topics", (work.tags ?? []).map((t) => named(t, pages.topic(t)))),
    ...(work.url ? [`- Link: ${pageUrl(work.url)}`] : []),
    ...(feedUrl !== null ? [feedLine(feedUrl, feedTitle)] : feedTitle ? [`- Site: ${defuse(feedTitle)}`] : []),
  ];
  const text = opts.text ?? workText(work);
  return `${lines.join("\n")}\n${text ? `\n${text}\n` : ""}`;
}
