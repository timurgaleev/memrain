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
