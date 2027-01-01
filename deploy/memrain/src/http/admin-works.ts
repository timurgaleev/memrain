/**
 * The admin's "Your publications" card: the owner's own feeds (RSS, Atom, a
 * YouTube channel or playlist, a podcast) that the published-works catalog reads
 * (core/published-works.ts), behind handleAdminApi's admin session,
 * same-origin check and cooldown.
 *
 *   GET  /admin/api/works        the setting (value masked, origin, revision), each feed as a
 *                                label with its token hidden, the catalog's size, how many works
 *                                hold an excerpt only, and the last scheduled run
 *   POST /admin/api/works/test   {url}: the address as typed (a feed, a blog, @name, a show on Apple
 *                                Podcasts): find the feed behind it through the SSRF guard and report
 *                                its label, title, number of works and the most that making them
 *                                searchable can cost; nothing is stored
 *   POST /admin/api/works/feeds  {add: url} | {remove: index}, with expected_revision: the new list
 *                                is built here, so a feed's full URL (and its token) never goes
 *                                back to the browser, and saved through core/settings-write.ts
 *                                (audited, masked, applied at once). A new feed must read as one.
 *   POST /admin/api/works/sync   fetch every feed now and update the catalog; one run at a time
 *   GET  /admin/api/works/list   ?q=&offset=&repeated=1: the works, newest first, 50 at a time
 *   POST /admin/api/works/link   {url}: put one article or video into the catalog
 *   POST /admin/api/works/refresh {slug}: take that work's new version, also over the owner's edits;
 *                                {all: true}: store the full text of works an earlier version kept an
 *                                excerpt of. Without {confirm: true} it answers with how many pages
 *                                that is and an estimate of the cost, and does nothing.
 */
import type { Storage } from "../core/storage.ts";
import { bootState, loadRuntimeRows, settingViews } from "../core/settings-effective.ts";
import { settingsStepUp, writeSettings } from "../core/settings-write.ts";
import { addWork, AddressError, countCatalog, countWorks, fullTextEstimateUsd, listWorks, probeFeed, refreshWork, syncPublishedWorks, WORKS_PER_PAGE, type SyncDeps } from "../core/published-works.ts";
import { FetchGuardError } from "../core/net/guarded-fetch.ts";
import { feedLabel, MAX_PUBLISHED_FEEDS, parsePublishedFeeds, PUBLISHED_FEEDS_ENV, PUBLISHED_WORKS_DAEMON, withoutHash } from "../core/published-works-config.ts";
import { daemonsStatus } from "../core/daemons/status.ts";
import { legacyKey } from "../core/runtime-config.ts";

export interface AdminWorksDeps {
  sessionFresh?: (req: Request) => Promise<boolean>;
  /** Test seam: name resolution and caps for the feed fetches. */
  fetch?: SyncDeps["fetch"];
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const MAX_URL = 2048;

export function isAdminWorksPath(p: string): boolean {
  return /^\/admin\/api\/works(?:\/(?:test|feeds|sync|list|link|refresh))?$/.test(p);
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
  const catalog = await countCatalog(engine).catch(() => null);
  return json({
    setting: views.get(PUBLISHED_FEEDS_ENV) ?? null,
    database,
    feeds: entriesOf(raw).map(describe),
    max: MAX_PUBLISHED_FEEDS,
    catalog: catalog?.works ?? null,
    excerpts: catalog?.excerpts ?? 0,
    last_run: lastRun,
    scheduler,
  });
}

const ENTER = "Enter an address.";

const addressOf = (raw: unknown): string | null => (typeof raw === "string" && raw.trim() !== "" && raw.length <= MAX_URL ? raw.trim() : null);

/** Why an address could not be read, in words for the person who typed it; anything else is not theirs to solve and throws on. */
function refusal(e: unknown): string {
  if (e instanceof AddressError) return e.message;
  if (e instanceof FetchGuardError) return `It could not be read: ${e.message}.`;
  throw e;
}

/** The same for a feed: every other failure is the address's too, since nothing but the address was read. */
const feedRefusal = (e: unknown): string => (e instanceof AddressError ? e.message : `It could not be read as a feed: ${e instanceof Error ? e.message : String(e)}.`);

async function test(req: Request, deps: AdminWorksDeps): Promise<Response> {
  const body = await req.json().catch(() => null) as { url?: unknown } | null;
  const url = addressOf(body?.url);
  if (url === null) return json({ ok: false, error: ENTER });
  try {
    const got = await probeFeed(url, deps.fetch ?? {});
    return json({ ok: true, label: feedLabel(got.feed), title: got.title, works: got.works, estimate_usd: got.estimate_usd });
  } catch (e) {
    return json({ ok: false, error: feedRefusal(e) });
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
    const url = addressOf(body.add);
    if (url === null) return json({ error: "invalid", message: ENTER }, 400);
    if (entries.length >= MAX_PUBLISHED_FEEDS) return json({ error: "invalid", message: `The list holds at most ${MAX_PUBLISHED_FEEDS} feeds.` }, 400);
    let feed: string;
    try {
      // Found again here: the address the test found may carry a token and never went to the browser.
      feed = parsePublishedFeeds((await probeFeed(url, deps.fetch ?? {})).feed)[0]!;
    } catch (e) {
      return json({ error: "invalid", message: feedRefusal(e) }, 400);
    }
    if (entries.some((e) => { try { return withoutHash(parsePublishedFeeds(e)[0]!) === feed; } catch { return false; } })) {
      return json({ error: "invalid", message: "That feed is already in the list." }, 400);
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

/** One writer of the catalog at a time in this process. */
async function alone(work: () => Promise<Response>): Promise<Response> {
  if (syncing) return json({ error: "busy", message: "Your publications are being read right now. Try again in a minute." }, 409);
  syncing = true;
  try {
    return await work();
  } finally {
    syncing = false;
  }
}

const writeDeps = (deps: AdminWorksDeps): SyncDeps => (deps.fetch ? { fetch: deps.fetch } : {});

const syncNow = (storage: Storage, deps: AdminWorksDeps, full = false): Promise<Response> => alone(async () => {
  const results = await syncPublishedWorks(storage, { ...writeDeps(deps), ...(full ? { full } : {}) });
  return json({ ok: results.every((r) => r.ok), results, catalog: await countWorks(storage.engine()).catch(() => null) });
});

async function list(url: URL, storage: Storage): Promise<Response> {
  const offset = Number(url.searchParams.get("offset") ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0) return json({ error: "bad_request", message: "offset is a whole number from 0" }, 400);
  const out = await listWorks(storage.engine(), { q: url.searchParams.get("q") ?? "", offset, repeated: url.searchParams.get("repeated") === "1" });
  return json({ ...out, next: offset + WORKS_PER_PAGE < out.total ? offset + WORKS_PER_PAGE : null });
}

async function link(req: Request, storage: Storage, deps: AdminWorksDeps): Promise<Response> {
  const body = await req.json().catch(() => null) as { url?: unknown } | null;
  const url = addressOf(body?.url);
  if (url === null) return json({ error: "invalid", message: ENTER }, 400);
  return alone(async () => {
    try {
      return json({ ok: true, ...await addWork(storage, url, writeDeps(deps)) });
    } catch (e) {
      return json({ error: "invalid", message: refusal(e) }, 400);
    }
  });
}

async function refresh(req: Request, storage: Storage, deps: AdminWorksDeps): Promise<Response> {
  const body = await req.json().catch(() => null) as { slug?: unknown; all?: unknown; confirm?: unknown } | null;
  if (body?.all === true) {
    const pages = (await countCatalog(storage.engine())).excerpts;
    if (body.confirm !== true) return json({ ok: false, pages, estimate_usd: fullTextEstimateUsd(pages) });
    return syncNow(storage, deps, true);
  }
  const slug = body?.slug;
  if (typeof slug !== "string" || slug === "" || slug.length > 500) return json({ error: "bad_request", message: "name the page of a work, or all" }, 400);
  return alone(async () => {
    try {
      return json({ ok: true, ...await refreshWork(storage, slug, writeDeps(deps)) });
    } catch (e) {
      return json({ error: "invalid", message: refusal(e) }, 400);
    }
  });
}

export async function handleAdminWorks(req: Request, url: URL, storage: Storage, deps: AdminWorksDeps = {}): Promise<Response | null> {
  const p = url.pathname;
  if (!isAdminWorksPath(p)) return null;
  if (p === "/admin/api/works") return req.method === "GET" ? overview(storage) : json({ error: "method_not_allowed" }, 405);
  if (p === "/admin/api/works/list") return req.method === "GET" ? list(url, storage) : json({ error: "method_not_allowed" }, 405);
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (p === "/admin/api/works/link") return link(req, storage, deps);
  if (p === "/admin/api/works/refresh") return refresh(req, storage, deps);
  if (p === "/admin/api/works/test") return test(req, deps);
  if (p === "/admin/api/works/feeds") return edit(req, storage, deps);
  return syncNow(storage, deps);
}
