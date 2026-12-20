/**
 * The owner's published-works feeds (`MEMRAIN_PUBLISHED_FEEDS`) and the daemon
 * that fetches them. Kept apart from published-works.ts so the settings check
 * and the daemon registry can read it without loading the page store.
 */
import type { DaemonSpec, DaemonTarget } from "./daemons/registry.ts";
import { checkUrl } from "./net/guarded-fetch.ts";

export const PUBLISHED_FEEDS_ENV = "MEMRAIN_PUBLISHED_FEEDS";
export const PUBLISHED_WORKS_JOB_KIND = "published_works";
export const MAX_PUBLISHED_FEEDS = 20;

const YOUTUBE_CHANNEL = /^https?:\/\/(?:www\.|m\.)?youtube\.com\/channel\/(UC[\w-]{22})\/?(?:[?#].*)?$/i;

/**
 * The feed URLs, in order and without repeats. A YouTube channel page
 * (`youtube.com/channel/UC…`) becomes its video feed. Throws on an entry that
 * is not an http(s) URL without credentials, or on more than 20 feeds.
 */
export function parsePublishedFeeds(raw: string | undefined): string[] {
  const out: string[] = [];
  for (const entry of (raw ?? "").split(/[\s,]+/)) {
    if (entry === "") continue;
    const yt = YOUTUBE_CHANNEL.exec(entry);
    const url = checkUrl(yt ? `https://www.youtube.com/feeds/videos.xml?channel_id=${yt[1]}` : entry).toString();
    if (!out.includes(url)) out.push(url);
  }
  if (out.length > MAX_PUBLISHED_FEEDS) throw new Error(`takes at most ${MAX_PUBLISHED_FEEDS} feeds`);
  return out;
}

// Path segments a feed address commonly has; any other segment may be a token.
const FEED_WORDS = new Set([
  "", "feed", "feeds", "rss", "rss2", "atom", "podcast", "podcasts", "blog", "posts", "news", "private", "public",
  "rss.xml", "atom.xml", "feed.xml", "index.xml", "videos.xml", "feed.rss", "feed.atom",
]);

// Query parameter names a feed address commonly has; any other name may be a token itself.
const QUERY_WORDS = new Set([
  "channel_id", "playlist_id", "user", "format", "type", "feed", "token", "key", "auth", "access_token", "api_key", "apikey",
  "id", "lang", "category", "tag", "page",
]);

/**
 * A feed URL as shown: query values replaced, and every path segment and
 * query parameter name that is not a common feed word, since a private feed
 * carries its token in the query (as a value or a bare name) or in any part
 * of the path, short or long.
 * shortcut: a plain name in the path (a blog's slug) is hidden too; the host
 * still names the feed. Widen FEED_WORDS only if owners miss a name in the label.
 */
export function feedLabel(feedUrl: string): string {
  const u = new URL(feedUrl);
  const path = u.pathname
    .split("/")
    .map((seg) => (FEED_WORDS.has(seg.toLowerCase()) ? seg : "…"))
    .join("/");
  const query = [...u.searchParams.keys()].map((k) => `${QUERY_WORDS.has(k.toLowerCase()) ? encodeURIComponent(k) : "…"}=…`).join("&");
  return `${u.origin}${path}${query ? `?${query}` : ""}`;
}

/** The setting's value as the admin and its change history show it: each feed as `feedLabel` shows it. */
export function maskPublishedFeeds(raw: string): string {
  return raw.split(/[\s,]+/).filter((e) => e !== "").map((e) => {
    try {
      const u = new URL(e);
      // Credentials in the URL are refused on save; one stored by hand is never shown.
      return u.username || u.password ? "…" : feedLabel(e);
    } catch {
      return "…";
    }
  }).join(" ");
}

/** The configured feeds; an unreadable value counts as none (the save check refuses it first). */
export function publishedFeeds(env: NodeJS.ProcessEnv = process.env): string[] {
  try {
    return parsePublishedFeeds(env[PUBLISHED_FEEDS_ENV]);
  } catch {
    return [];
  }
}

/** The owner's brain, once a feed is configured; nothing otherwise. */
export async function publishedWorksTargets(): Promise<DaemonTarget[]> {
  return publishedFeeds().length > 0 ? [{ sourceId: "default" }] : [];
}

/**
 * Every 6 hours, while at least one feed is set. No model call: its only cost
 * is embedding the new pages (a fraction of a cent per run), which goes through
 * the spend ledger and its caps like any embedding, so it is not marked paid
 * and needs no brain-wide cap. The scheduler itself needs MEMRAIN_DAEMONS=1.
 */
export const PUBLISHED_WORKS_DAEMON: DaemonSpec = {
  name: "published_works",
  kind: PUBLISHED_WORKS_JOB_KIND,
  schedule: { cron: "17 */6 * * *" },
  lane: "short",
  paid: false,
  defaultEnabled: true,
  targets: publishedWorksTargets,
  timeoutMs: 10 * 60_000,
  // A failed run is redone by the next window.
  maxRetries: 0,
};
