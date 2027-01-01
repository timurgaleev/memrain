/**
 * From the address a person has (a YouTube handle or channel page, a playlist,
 * a blog's home page, a show on Apple Podcasts) to the feed behind it. Every
 * request goes through net/guarded-fetch.ts: public addresses only, each
 * redirect checked, size and time capped. Nothing is stored.
 */
import { checkUrl, guardedFetch, type GuardedFetchOptions, type GuardedResponse } from "./net/guarded-fetch.ts";
import { decodeBody, feedLinks, parseFeed, youtubeChannelId, youtubeVideoId, type ParsedFeed } from "./published-works-parse.ts";

const FEED_MAX_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const FEED_ACCEPT = "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.1";
const PAGE_ACCEPT = "text/html, application/xhtml+xml;q=0.9, application/rss+xml;q=0.8, application/atom+xml;q=0.8, */*;q=0.1";

/** Test seams for the fetch: name resolution and caps. */
export type FetchSeams = Partial<Pick<GuardedFetchOptions, "lookup" | "timeoutMs" | "maxBytes">>;

/** A reason to show the person as it is. */
export class AddressError extends Error {}

export function fetchFeed(url: string, seams: FetchSeams = {}): Promise<GuardedResponse> {
  return guardedFetch(url, { maxBytes: FEED_MAX_BYTES, timeoutMs: TIMEOUT_MS, accept: FEED_ACCEPT, ...seams });
}

/** A web page. YouTube shows a visitor from the EU its consent page first, unless the request says the choice was made. */
export function fetchPage(url: string, seams: FetchSeams = {}): Promise<GuardedResponse> {
  const youtube = /(?:^|\.)youtube\.com$/.test(new URL(url).hostname);
  return guardedFetch(url, { maxBytes: FEED_MAX_BYTES, timeoutMs: TIMEOUT_MS, accept: PAGE_ACCEPT, ...(youtube ? { headers: { cookie: "SOCS=CAI" } } : {}), ...seams });
}

/** The address as typed, made one that can be fetched: `@name` is a YouTube handle, a bare name gets https. */
export function typedAddress(raw: string): URL {
  const s = raw.trim();
  if (/\s/.test(s)) throw new AddressError("Enter one address, without spaces.");
  if (/^@[\w.\-·]{1,60}$/u.test(s)) return new URL(`https://www.youtube.com/${s}`);
  try {
    return checkUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
  } catch (e) {
    throw new AddressError(`That address cannot be used: ${e instanceof Error ? e.message : String(e)}.`);
  }
}

const youtubeFeed = (query: string): string => `https://www.youtube.com/feeds/videos.xml?${query}`;

/** Places that keep a show's feed to themselves. */
const CLOSED_PLACES = /(?:^|\.)(?:spotify\.com|audible\.[a-z.]+|music\.amazon\.[a-z.]+|pca\.st|pocketcasts\.com)$/;

export interface FoundFeed {
  feed: string;
  parsed: ParsedFeed;
}

async function readFeed(url: string, seams: FetchSeams): Promise<FoundFeed> {
  const res = await fetchFeed(url, seams);
  if (res.status !== 200) throw new AddressError(`The address answered HTTP ${res.status}.`);
  return { feed: url, parsed: parseFeed(decodeBody(res.body, res.contentType), url) };
}

async function youtube(url: URL, seams: FetchSeams): Promise<FoundFeed> {
  if (url.pathname.startsWith("/feeds/")) return readFeed(url.toString(), seams);
  const list = url.searchParams.get("list");
  if (url.pathname === "/playlist" && list && /^[\w-]{10,80}$/.test(list)) return readFeed(youtubeFeed(`playlist_id=${list}`), seams);
  if (youtubeVideoId(url.toString()) !== null) throw new AddressError("That is one video. Add it under \"Or add one post or video\", or enter the channel's address here.");
  const channel = /^\/channel\/(UC[\w-]{22})(?:\/|$)/.exec(url.pathname)?.[1];
  if (channel) return readFeed(youtubeFeed(`channel_id=${channel}`), seams);
  const [, first = "", second = ""] = url.pathname.split("/");
  const page = first.startsWith("@") ? `/${first}` : ["c", "user"].includes(first) && second ? `/${first}/${second}` : null;
  if (page === null) throw new AddressError("Enter the address of a YouTube channel or playlist, for example youtube.com/@name.");
  const res = await fetchPage(`https://www.youtube.com${page}`, seams);
  if (res.status === 404) throw new AddressError("YouTube has no channel with that name.");
  const id = res.status === 200 ? youtubeChannelId(decodeBody(res.body, res.contentType)) : null;
  if (id === null) throw new AddressError("YouTube did not say which channel that is. Open the channel, choose Share and then Copy channel ID, and enter youtube.com/channel/ followed by that ID.");
  return readFeed(youtubeFeed(`channel_id=${id}`), seams);
}

async function applePodcast(url: URL, seams: FetchSeams): Promise<FoundFeed> {
  const id = /\/id(\d{1,20})(?:\/|$)/.exec(url.pathname)?.[1];
  if (!id) throw new AddressError("Enter the address of the show on Apple Podcasts: it ends in id and a number.");
  const res = await guardedFetch(`https://itunes.apple.com/lookup?id=${id}`, { maxBytes: 1024 * 1024, timeoutMs: TIMEOUT_MS, accept: "application/json", ...seams });
  let feed: unknown;
  try {
    feed = (JSON.parse(res.body.toString("utf8")) as { results?: Array<{ feedUrl?: unknown }> }).results?.[0]?.feedUrl;
  } catch {
    feed = undefined;
  }
  if (res.status !== 200 || typeof feed !== "string") throw new AddressError("Apple Podcasts does not name a feed for this show. Enter the feed's own address.");
  return readFeed(checkUrl(feed).toString(), seams);
}

/** The feed an address leads to, read once to prove it. Throws AddressError with what to do instead. */
export async function findFeed(raw: string, seams: FetchSeams = {}): Promise<FoundFeed> {
  const url = typedAddress(raw);
  const host = url.hostname.toLowerCase();
  if (/^(?:(?:www|m|music)\.)?youtube\.com$/.test(host) || host === "youtu.be") return youtube(url, seams);
  if (host === "podcasts.apple.com" || host === "itunes.apple.com") return applePodcast(url, seams);
  if (CLOSED_PLACES.test(host)) {
    throw new AddressError(`${host.replace(/^(?:www|open)\./, "")} does not give out a show's feed. Enter the show on Apple Podcasts, or the feed's address from your podcast host.`);
  }
  const res = await fetchPage(url.toString(), seams);
  if (res.status !== 200) throw new AddressError(`The address answered HTTP ${res.status}.`);
  const text = decodeBody(res.body, res.contentType);
  let notFeed: unknown;
  try {
    return { feed: url.toString(), parsed: parseFeed(text, url.toString()) };
  } catch (e) {
    notFeed = e;
  }
  const links = feedLinks(text, res.url);
  if (links.length === 0) {
    throw new AddressError(/<html[\s>]/i.test(text.slice(0, 4096)) ? "This page does not name a feed. Look for \"RSS\" on the site and enter that address."
      : `It could not be read as a feed: ${notFeed instanceof Error ? notFeed.message : String(notFeed)}.`);
  }
  let last: unknown;
  for (const link of links) {
    try {
      return await readFeed(link, seams);
    } catch (e) {
      last = e;
    }
  }
  throw new AddressError(`The page names a feed, but it could not be read: ${last instanceof Error ? last.message.replace(/\.$/, "") : String(last)}.`);
}
