/**
 * The admin's "Your publications" card: the owner's own feeds (RSS, Atom, a
 * YouTube channel) that the published-works catalog reads
 * (core/published-works.ts), behind handleAdminApi's admin session,
 * same-origin check and cooldown.
 *
 *   GET  /admin/api/works        the setting (value masked, origin, revision), each feed as a
 *                                label with its token hidden, the catalog's size and the last
 *                                scheduled run
 *   POST /admin/api/works/test   {url}: fetch it through the SSRF guard and report its title and
 *                                number of works; nothing is stored
 *   POST /admin/api/works/feeds  {add: url} | {remove: index}, with expected_revision: the new list
 *                                is built here, so a feed's full URL (and its token) never goes
 *                                back to the browser, and saved through core/settings-write.ts
 *                                (audited, masked, applied at once). A new feed must read as one.
 *   POST /admin/api/works/sync   fetch every feed now and update the catalog; one run at a time
 */
import type { Storage } from "../core/storage.ts";
import { bootState, loadRuntimeRows, settingViews } from "../core/settings-effective.ts";
import { settingsStepUp, writeSettings } from "../core/settings-write.ts";
import { legacyKey } from "../core/runtime-config.ts";
import { countWorks, probeFeed, syncPublishedWorks, type SyncDeps } from "../core/published-works.ts";
import { feedLabel, MAX_PUBLISHED_FEEDS, parsePublishedFeeds, PUBLISHED_FEEDS_ENV, PUBLISHED_WORKS_DAEMON } from "../core/published-works-config.ts";
import { daemonsStatus } from "../core/daemons/status.ts";

export interface AdminWorksDeps {
  sessionFresh?: (req: Request) => Promise<boolean>;
  /** Test seam: name resolution and caps for the feed fetches. */
  fetch?: SyncDeps["fetch"];
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const MAX_URL = 2048;

export function isAdminWorksPath(p: string): boolean {
  return p === "/admin/api/works" || p === "/admin/api/works/test" || p === "/admin/api/works/feeds" || p === "/admin/api/works/sync";
}

const entriesOf = (raw: string | null | undefined): string[] => (raw ?? "").split(/[\s,]+/).filter((e) => e !== "");

/** One configured entry as shown: its label (token hidden) and kind, or a problem. */
function describe(entry: string, index: number): { index: number; label: string; kind: "youtube" | "feed" | "invalid" } {
  try {
    const url = parsePublishedFeeds(entry)[0]!;
    return { index, label: feedLabel(url), kind: url.startsWith("https://www.youtube.com/feeds/") ? "youtube" : "feed" };
  } catch {
    return { index, label: "An entry that is not a feed address", kind: "invalid" };
  }
}

/** The stored row the list is edited from (the current spelling before the legacy one), with its revision. */
async function storedRow(storage: Storage): Promise<{ value: string; revision: number } | null> {
  const rows = await loadRuntimeRows(storage.engine());
  const row = rows.find((r) => r.key === PUBLISHED_FEEDS_ENV) ?? rows.find((r) => r.key === legacyKey(PUBLISHED_FEEDS_ENV));
  return row ? { value: row.value, revision: row.revision ?? 0 } : null;
}

async function overview(storage: Storage): Promise<Response> {
  const engine = storage.engine();
  const { views, database } = await settingViews(engine, [PUBLISHED_FEEDS_ENV]);
  const env = bootState().realEnv;
  const pinned = env[PUBLISHED_FEEDS_ENV] ?? env[legacyKey(PUBLISHED_FEEDS_ENV)];
  const raw = pinned ?? (await storedRow(storage).catch(() => null))?.value ?? null;
  let lastRun: { at: string; outcome: string | null } | null = null;
  let scheduler = false;
  try {
    const report = await daemonsStatus(engine);
    scheduler = report.scheduler.enabled_here;
    const d = report.daemons.find((x) => x.name === PUBLISHED_WORKS_DAEMON.name);
    const runs = d ? [d, ...d.sources].filter((r) => r.last_run_at) : [];
    const latest = runs.sort((a, b) => (a.last_run_at! < b.last_run_at! ? 1 : -1))[0];
    if (latest) lastRun = { at: latest.last_run_at!, outcome: latest.last_outcome };
  } catch {
    // The run history only annotates the card.
  }
  return json({
    setting: views.get(PUBLISHED_FEEDS_ENV) ?? null,
    database,
    feeds: entriesOf(raw).map(describe),
    max: MAX_PUBLISHED_FEEDS,
    catalog: await countWorks(engine).catch(() => null),
    last_run: lastRun,
    scheduler,
  });
}

/** The feed a URL names, checked by form (credentials, scheme, YouTube channel page made its feed); a reason when it is not one. */
function feedOf(raw: unknown): string | { error: string } {
  if (typeof raw !== "string" || raw.trim() === "" || raw.length > MAX_URL) return { error: "Enter the feed's address." };
  try {
    const [url] = parsePublishedFeeds(raw.trim());
    return url ?? { error: "Enter the feed's address." };
  } catch (e) {
    return { error: `That address cannot be used: ${e instanceof Error ? e.message : String(e)}.` };
  }
}

async function test(req: Request, deps: AdminWorksDeps): Promise<Response> {
  const body = await req.json().catch(() => null) as { url?: unknown } | null;
  const feed = feedOf(body?.url);
  if (typeof feed !== "string") return json({ ok: false, error: feed.error });
  try {
    const got = await probeFeed(feed, deps.fetch ?? {});
    return json({ ok: true, label: feedLabel(feed), title: got.title, works: got.works });
  } catch (e) {
    return json({ ok: false, label: feedLabel(feed), error: `It could not be read as a feed: ${e instanceof Error ? e.message : String(e)}.` });
  }
}

async function edit(req: Request, storage: Storage, deps: AdminWorksDeps): Promise<Response> {
  const body = await req.json().catch(() => null) as { add?: unknown; remove?: unknown; expected_revision?: unknown } | null;
  const rev = body?.expected_revision;
  if (rev !== null && !(typeof rev === "number" && Number.isSafeInteger(rev) && rev >= 0)) {
    return json({ error: "bad_request", message: "expected_revision is required: the revision the list was loaded at, or null" }, 400);
  }
  if (settingsStepUp([PUBLISHED_FEEDS_ENV]) && !((await deps.sessionFresh?.(req)) ?? false)) return json({ error: "reauth_required" }, 403);
  const row = await storedRow(storage);
  const entries = entriesOf(row?.value);
  let next: string[];
  if (body?.add !== undefined) {
    const feed = feedOf(body.add);
    if (typeof feed !== "string") return json({ error: "invalid", message: feed.error }, 400);
    if (entries.some((e) => { try { return parsePublishedFeeds(e)[0] === feed; } catch { return false; } })) {
      return json({ error: "invalid", message: "That feed is already in the list." }, 400);
    }
    if (entries.length >= MAX_PUBLISHED_FEEDS) return json({ error: "invalid", message: `The list holds at most ${MAX_PUBLISHED_FEEDS} feeds.` }, 400);
    try {
      await probeFeed(feed, deps.fetch ?? {});
    } catch (e) {
      return json({ error: "invalid", message: `It could not be read as a feed: ${e instanceof Error ? e.message : String(e)}.` }, 400);
    }
    next = [...entries, feed];
  } else if (typeof body?.remove === "number" && Number.isInteger(body.remove) && body.remove >= 0 && body.remove < entries.length) {
    next = entries.filter((_, i) => i !== body.remove);
  } else {
    return json({ error: "bad_request", message: "name a feed to add, or the index of one to remove" }, 400);
  }
  const out = await writeSettings(storage.engine(), [{ key: PUBLISHED_FEEDS_ENV, value: next.length > 0 ? next.join(" ") : null, expectedRevision: rev as number | null }], { via: "admin", who: "admin" });
  const mine = out.results[0]!;
  if (!out.ok || !mine.ok) {
    const status = !mine.ok && (mine.error === "invalid" || mine.error === "unknown") ? 400 : 409;
    return json({ ok: false, results: out.results }, status);
  }
  return json({ ok: true, applied: mine.applied, feeds: next.map(describe) });
}

let syncing = false;

async function syncNow(storage: Storage, deps: AdminWorksDeps): Promise<Response> {
  if (syncing) return json({ error: "busy", message: "A sync is already running." }, 409);
  syncing = true;
  try {
    const results = await syncPublishedWorks(storage, deps.fetch ? { fetch: deps.fetch } : {});
    return json({ ok: results.every((r) => r.ok), results, catalog: await countWorks(storage.engine()).catch(() => null) });
  } finally {
    syncing = false;
  }
}

export async function handleAdminWorks(req: Request, url: URL, storage: Storage, deps: AdminWorksDeps = {}): Promise<Response | null> {
  const p = url.pathname;
  if (!isAdminWorksPath(p)) return null;
  if (p === "/admin/api/works") return req.method === "GET" ? overview(storage) : json({ error: "method_not_allowed" }, 405);
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (p === "/admin/api/works/test") return test(req, deps);
  if (p === "/admin/api/works/feeds") return edit(req, storage, deps);
  return syncNow(storage, deps);
}
