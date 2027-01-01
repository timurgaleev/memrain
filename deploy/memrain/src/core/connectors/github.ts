/**
 * The GitHub connector: mirror a repository's issues and pull requests into one
 * named source.
 *
 * One run pages through `/repos/<owner>/<repo>/issues` (GitHub lists pull
 * requests there too) newest `updated_at` first, from the watermark minus the
 * gap-heal window, or from the start with `full`. The list is paged by page
 * number, so an item updated mid-run moves; newest-first moves it onto a page
 * already read, which repeats a later item instead of skipping one, and the
 * watermark never passes the run's start, so the moved item's new version is
 * the next run's. Each item is rendered,
 * secret-scanned and written through `putPage`, whose content-hash no-op makes
 * an unchanged item free; only pages that changed are mirrored into search.
 * An item that is new or has a new `updated_at` is written with its comments
 * and reviews (github-comments.ts); nothing is asked about one stored at its
 * version, unless GitHub counts another number of comments than when they were
 * read. A run that stops on GitHub's rate limit, or at its own share of
 * requests, ends as partial, and the next one goes on with the items not stored
 * yet. An item whose comments fail run after run is held alone: the rest goes
 * on, and it is asked for again by its number.
 * Wiki links are synced after every page of the run is written, so a reference
 * to an item written later in the same run still resolves.
 *
 * The run ends:
 *   auth_required / forbidden — on the first 401 / 403 (or 404: a private
 *     repository the token cannot see); nothing after it is fetched;
 *   partial — a page fetch failed (rate limit past the cap, server error after
 *     retries, challenge page, a pagination link off the origin), or an item
 *     could not be written for a reason a retry may fix;
 *   nothing_new — the delta was empty;
 *   success — otherwise.
 * Only success and nothing_new move the watermark. An item refused for a
 * reason a retry cannot fix (a credential under `reject`, a slug another
 * source owns, an element that is not an item) is counted, audited and kept
 * in the connector's refusal ledger, which the doctor names; it does not hold
 * the watermark back, or one bad item would re-fetch an ever-growing delta.
 */
import type { Engine } from "../engine/interface.ts";
import type { Storage } from "../storage.ts";
import type { EmbedFn } from "../indexer.ts";
import { putPage } from "../pages.ts";
import { mirrorPage } from "../page-index.ts";
import { syncWikilinksForPage } from "../links.ts";
import { logIngest } from "../ingest-log.ts";
import { OperationError } from "../operation-error.ts";
import { getRecipeState, setRecipeState } from "../recipe-state.ts";
import { getSource } from "../sources.ts";
import {
  auditRejection,
  auditSecrets,
  describeFindings,
  SecretRejectedError,
  secretDisposition,
} from "../secret-scan.ts";
import { ConnectorClient, ConnectorRequestError, type FetchFn } from "./client.ts";
import { countMoved, readGithubTalk, storedItems } from "./github-comments.ts";
import { itemSlug, parseGithubItem, renderItem, type GithubTalk, type RenderedItem } from "./github-render.ts";
import type { ConnectorRunCounts, ConnectorRunStatus, ResponseClass } from "./types.ts";
import {
  connectorRecipeId,
  gapHealMinutes,
  laterOf,
  readWatermark,
  recordRun,
  sinceFor,
  updateRefused,
  type RefusedItem,
} from "./watermark.ts";

export const GITHUB_API_ORIGIN = "https://api.github.com";
export const GITHUB_PROVIDER = "github";
const WRITTEN_BY = "connector-github";
const PER_PAGE = 100;
/** 100 000 items; a run past this stops as partial rather than looping forever. */
const MAX_PAGES = 1000;
const LOG_SLUG_CAP = 500;
const UNPARSED = "(unparsed)";
/** Items whose comments GitHub could not give before the run takes it for an outage and stops. */
const MAX_TALK_FAILURES = 3;
/** Runs in which an item failed so at one version before the rest stops waiting for it. */
const MAX_TALK_TRIES = 3;
/** Items that wait and are asked for again in one run. */
const WAITING_PER_RUN = 5;
/** Requests one run sends, its pages of the list included, as a connected account's does (GITHUB_REQUESTS_PER_RUN). */
const REQUESTS_PER_RUN = 300;
/** What stays for comments when the list alone took more: every run stores something. */
const TALK_REQUESTS_AT_LEAST = 60;

// GitHub's documented limits: owner up to 39 chars of [A-Za-z0-9-], a
// repository name up to 100 of [A-Za-z0-9._-]. Both bounded, so linear.
const OWNER_RE = /^[a-z0-9][a-z0-9-]{0,38}$/i;
const REPO_RE = /^[\w.-]{1,100}$/;

export interface RepoRef {
  owner: string;
  repo: string;
}

/** Parse `owner/repo`, or null when it is not one. */
export function parseRepoRef(s: string): RepoRef | null {
  const slash = s.indexOf("/");
  if (slash === -1 || s.includes("/", slash + 1)) return null;
  const owner = s.slice(0, slash);
  const repo = s.slice(slash + 1);
  if (!OWNER_RE.test(owner) || !REPO_RE.test(repo) || repo === "." || repo === "..") return null;
  return { owner, repo };
}

/** GitHub names compare case-insensitively, so the target (and its watermark) does too. */
export function githubTarget(ref: RepoRef, sourceId: string): string {
  return `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}@${sourceId}`;
}

/** The headers every GitHub API request sends. */
export const GITHUB_HEADERS: Readonly<Record<string, string>> = {
  "Accept": "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "memrain-connector",
};

export function githubClient(token: string, opts: { fetch?: FetchFn; now?: () => number; sleep?: (ms: number) => Promise<void> } = {}): ConnectorClient {
  return new ConnectorClient({
    origin: GITHUB_API_ORIGIN,
    token,
    headers: { ...GITHUB_HEADERS },
    ...opts,
  });
}

export function issuesPath(ref: RepoRef, since: string | null): string {
  const q = new URLSearchParams({ state: "all", sort: "updated", direction: "desc", per_page: String(PER_PAGE) });
  if (since !== null) q.set("since", since);
  return `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/issues?${q.toString()}`;
}

export interface GithubSyncResult {
  provider: "github";
  target: string;
  source_id: string;
  status: ConnectorRunStatus;
  full: boolean;
  since: string | null;
  counts: ConnectorRunCounts;
  redactions: number;
  mirror_failures: number;
  links_added: number;
  error_class: ResponseClass | null;
  http_status: number | null;
  error: string | null;
  watermark_before: string | null;
  watermark_after: string | null;
  rejected: Array<{ slug: string; reason: string }>;
  /** `retryable`: the next run tries it again; otherwise it is in the refusal ledger. */
  failed: Array<{ slug: string; code: string; reason: string; retryable: boolean }>;
}

export interface FetchedItems {
  items: unknown[];
  /** Pages asked for. */
  requests: number;
  /** The response class that stopped paging early, if any. */
  stopClass: ResponseClass | null;
  stopStatus: number | null;
  stopError: string | null;
}

/** Page through the list. Stops at the first page that is not `ok`. */
export async function fetchIssuePages(client: ConnectorClient, ref: RepoRef, since: string | null): Promise<FetchedItems> {
  const items: unknown[] = [];
  let path: string | null = issuesPath(ref, since);
  let requests = 0;
  for (let page = 0; path !== null; page++) {
    if (page >= MAX_PAGES) {
      return { items, requests, stopClass: "server_error", stopStatus: null, stopError: `stopped after ${MAX_PAGES} pages` };
    }
    let res;
    requests++;
    try {
      res = await client.get(path);
    } catch (e) {
      if (!(e instanceof ConnectorRequestError)) throw e;
      return { items, requests, stopClass: "challenge", stopStatus: null, stopError: e.message };
    }
    if (res.class !== "ok") return { items, requests, stopClass: res.class, stopStatus: res.status, stopError: res.error };
    if (!Array.isArray(res.body)) {
      return { items, requests, stopClass: "challenge", stopStatus: res.status, stopError: "list response is not an array" };
    }
    items.push(...res.body);
    path = res.next;
  }
  return { items, requests, stopClass: null, stopStatus: null, stopError: null };
}

/**
 * One element per item number, the most recently updated: newest-first paging
 * repeats an item when the list shifts under it.
 */
export function dedupeItems(raw: readonly unknown[]): unknown[] {
  const out: unknown[] = [];
  const at = new Map<number, number>();
  for (const r of raw) {
    const item = parseGithubItem(r);
    if (item === null) {
      out.push(r);
      continue;
    }
    const seen = at.get(item.number);
    if (seen === undefined) {
      at.set(item.number, out.length);
      out.push(r);
    } else if (Date.parse(item.updated_at) > Date.parse(parseGithubItem(out[seen])!.updated_at)) {
      out[seen] = r;
    }
  }
  return out;
}

/** A write refusal the same input will meet again on every run. */
export function isDeterministicRefusal(e: OperationError): boolean {
  return e instanceof SecretRejectedError || e.code === "permission_denied" || e.code === "invalid_params" || e.code === "unsupported" || e.code === "page_shrink_refused";
}

function earlierOf(a: string, b: string): string {
  return Date.parse(b) < Date.parse(a) ? b : a;
}

/** The run status for a fetch that stopped on `cls` (null: it did not stop). */
function statusForStop(cls: ResponseClass | null): ConnectorRunStatus | null {
  if (cls === null || cls === "ok") return null;
  if (cls === "auth_required") return "auth_required";
  if (cls === "forbidden") return "forbidden";
  return "partial";
}

export interface RenderPreview {
  items: number;
  issues: number;
  pull_requests: number;
  rejected: number;
  invalid: number;
  redactions: number;
}

/** Render every fetched item without writing: what `--dry-run` reports. */
export function previewItems(ref: RepoRef, fetched: readonly unknown[]): RenderPreview {
  const raw = dedupeItems(fetched);
  const out: RenderPreview = { items: raw.length, issues: 0, pull_requests: 0, rejected: 0, invalid: 0, redactions: 0 };
  for (const r of raw) {
    const item = parseGithubItem(r);
    if (item === null) {
      out.invalid++;
      continue;
    }
    if (item.is_pull_request) out.pull_requests++;
    else out.issues++;
    try {
      out.redactions += renderItem(ref.owner, ref.repo, item).findings.length;
    } catch (e) {
      if (!(e instanceof SecretRejectedError)) throw e;
      out.rejected++;
    }
  }
  return out;
}

/** Audit a refusal once per identical finding set, so a re-fetch in the gap window adds no rows. */
async function auditRejectionOnce(storage: Storage, e: SecretRejectedError, ref: string, sourceId: string): Promise<void> {
  const seen = await storage.engine().query(
    `SELECT 1 FROM ingest_log
      WHERE source_type = 'secret-rejected' AND source_ref = $1 AND source_id = $2 AND summary = $3
      LIMIT 1`,
    [ref, sourceId, describeFindings(e.findings)],
  );
  if (seen.rows.length === 0) await auditRejection(storage.engine(), e, ref, sourceId);
}

export interface GithubSyncOptions {
  ref: RepoRef;
  sourceId: string;
  client: ConnectorClient;
  full?: boolean;
  now?: () => number;
  embedFn?: EmbedFn;
}

/** Refuse a source that does not exist or is not a `github` source. */
export async function assertGithubSource(storage: Storage, sourceId: string): Promise<void> {
  const source = await getSource(storage.engine(), sourceId);
  if (source === null) {
    throw new OperationError(
      "invalid_params",
      `unknown source '${sourceId}'`,
      "Register it first: memrain sources register <id> --kind github --path-prefix github/<owner>/<repo>/",
    );
  }
  if (source.kind !== "github") {
    throw new OperationError(
      "invalid_params",
      `source '${sourceId}' is kind '${source.kind}', not 'github'`,
      "Connector pages go only into a source registered with --kind github.",
    );
  }
}

async function writeItem(
  storage: Storage,
  rendered: RenderedItem,
  sourceId: string,
  opts: GithubSyncOptions,
  result: GithubSyncResult,
  changed: RenderedItem[],
): Promise<void> {
  const put = await putPage(storage, {
    slug: rendered.slug,
    type: rendered.type,
    sealSecrets: false,
    allowAdHocType: true,
    title: rendered.title,
    markdown_body: rendered.body,
    compiled_truth: rendered.truth,
    written_by: WRITTEN_BY,
    source_id: sourceId,
    outsideText: true,
    keepOwnText: true,
  });
  if (put.held) throw new OperationError("conflict", `Import held: ${put.held}`);
  const body = put.outside_body!;
  if (!put.changed && !put.created) {
    result.counts.pages_unchanged++;
    return;
  }
  result.counts.pages_written++;
  changed.push({ ...rendered, body });
  // Under `flag` the credential is still in the text and putPage audited it.
  if (secretDisposition() !== "flag") await auditSecrets(storage.engine(), rendered.findings, rendered.slug, sourceId);
  // Issue and PR text is written by whoever can open one, so it is indexed as
  // untrusted: gate-owned frontmatter markers are stripped, never honoured.
  const ok = await mirrorPage(
    storage,
    { slug: rendered.slug, title: rendered.title, markdown_body: body, content_hash: put.content_hash, source_id: sourceId },
    { remote: true, timingLabel: "connector_github", ...(opts.embedFn ? { embedFn: opts.embedFn } : {}) },
  );
  if (!ok) result.mirror_failures++;
}

/** An item whose comments GitHub did not give, run after run: at MAX_TALK_TRIES it no longer holds the watermark and is asked for by its number. */
interface WaitingItem {
  slug: string;
  number: number;
  version: string;
  tries: number;
  /** ISO time of the last try. */
  at: string;
}
const WAITING_KEY = "waiting";
const MAX_WAITING = 200;

async function readWaiting(engine: Engine, recipeId: string): Promise<Map<string, WaitingItem>> {
  const row = await getRecipeState<{ items: WaitingItem[] }>(engine, recipeId, WAITING_KEY);
  return new Map((Array.isArray(row?.items) ? row.items : []).map((w) => [w.slug, w]));
}

/** Ask by their numbers for the items that wait and are not listed any more, the longest waiting first; one that is gone stops waiting. */
async function askWaiting(client: ConnectorClient, ref: RepoRef, waiting: Map<string, WaitingItem>, listed: ReadonlySet<number>): Promise<unknown[]> {
  const out: unknown[] = [];
  const due = [...waiting.values()].filter((w) => w.tries >= MAX_TALK_TRIES && !listed.has(w.number)).sort((a, b) => a.at.localeCompare(b.at));
  for (const w of due.slice(0, WAITING_PER_RUN)) {
    const res = await client.get(`/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/issues/${w.number}`);
    if (res.class === "ok") out.push(res.body);
    else if (res.class === "forbidden" || res.status === 410) waiting.delete(w.slug);
    else break;
  }
  return out;
}

export async function syncGithub(storage: Storage, opts: GithubSyncOptions): Promise<GithubSyncResult> {
  const { ref, sourceId } = opts;
  await assertGithubSource(storage, sourceId);
  const engine = storage.engine();
  const now = opts.now ?? Date.now;
  const target = githubTarget(ref, sourceId);
  const recipeId = connectorRecipeId(GITHUB_PROVIDER, target);
  const watermarkBefore = await readWatermark(engine, recipeId);
  const since = opts.full ? null : sinceFor(watermarkBefore, gapHealMinutes());

  const result: GithubSyncResult = {
    provider: "github",
    target,
    source_id: sourceId,
    status: "success",
    full: opts.full === true,
    since,
    counts: { items: 0, pages_written: 0, pages_unchanged: 0, items_rejected: 0, items_failed: 0 },
    redactions: 0,
    mirror_failures: 0,
    links_added: 0,
    error_class: null,
    http_status: null,
    error: null,
    watermark_before: watermarkBefore,
    watermark_after: watermarkBefore,
    rejected: [],
    failed: [],
  };

  const fetchStart = new Date(now()).toISOString();
  const fetched = await fetchIssuePages(opts.client, ref, since);
  const waiting = await readWaiting(engine, recipeId);
  let stopStatus = statusForStop(fetched.stopClass);
  result.error_class = fetched.stopClass;
  result.http_status = fetched.stopStatus;
  result.error = fetched.stopError;

  const changed: RenderedItem[] = [];
  const settled = new Set<string>();
  const refused: RefusedItem[] = [];
  let retryable = 0;
  let maxUpdated: string | null = null;
  const refuse = (slug: string, code: string, reason: string): void => {
    refused.push({ slug, code, reason, at: fetchStart });
  };
  // A refused credential ends the run before anything is written: the items
  // of a page that did arrive belong to a token the provider no longer honours.
  const processed = stopStatus !== "auth_required" && stopStatus !== "forbidden";
  if (processed) {
    const listed = new Set(fetched.items.flatMap((i) => parseGithubItem(i)?.number ?? []));
    const again = stopStatus === null ? await askWaiting(opts.client, ref, waiting, listed) : [];
    const items = dedupeItems([...again, ...fetched.items]).map(parseGithubItem);
    const stored = await storedItems(engine, sourceId, items.filter((i) => i !== null).map((i) => itemSlug(ref.owner, ref.repo, i)));
    let talkFailures = 0;
    let requestsLeft = Math.max(TALK_REQUESTS_AT_LEAST, REQUESTS_PER_RUN - fetched.requests - again.length);
    for (const item of items) {
      result.counts.items++;
      if (item === null) {
        result.counts.items_failed++;
        result.failed.push({ slug: UNPARSED, code: "invalid_item", reason: "list element is not an issue", retryable: false });
        refuse(UNPARSED, "invalid_item", "list element is not an issue");
        continue;
      }
      maxUpdated = laterOf(maxUpdated, item.updated_at);
      const slug = itemSlug(ref.owner, ref.repo, item);
      const before = stored.get(slug);
      const current = before !== undefined && before.version === item.updated_at && !countMoved(before, item);
      if (current && before.talk) {
        result.counts.pages_unchanged++;
        settled.add(slug);
        waiting.delete(slug);
        continue;
      }
      let talk: GithubTalk | undefined;
      if (!current) {
        // The dearest item left may take a little more than is left; the next one is the next run's.
        if (requestsLeft <= 0) {
          stopStatus = "partial";
          result.error = `this run sent its share of ${REQUESTS_PER_RUN} requests; the next run goes on with the items not read yet`;
          break;
        }
        const got = await readGithubTalk(opts.client, ref.owner, ref.repo, item, before?.kept);
        requestsLeft -= got.requests;
        if (!got.ok) {
          const { response } = got;
          result.counts.items_failed++;
          result.failed.push({ slug, code: "comments_failed", reason: response.error ?? "its comments could not be read", retryable: true });
          const all = response.class === "rate_limited" || response.class === "auth_required";
          if (!all) {
            const prior = waiting.get(slug);
            const tries = (prior?.version === item.updated_at ? prior.tries : 0) + 1;
            waiting.set(slug, { slug, number: item.number, version: item.updated_at, tries, at: fetchStart });
            if (tries >= MAX_TALK_TRIES) continue;
            retryable++;
            if (got.own || ++talkFailures < MAX_TALK_FAILURES) continue;
          }
          stopStatus = statusForStop(response.class);
          result.error_class = response.class;
          result.http_status = response.status;
          result.error = response.error;
          break;
        }
        talk = got.talk;
      }
      let rendered: RenderedItem;
      try {
        rendered = renderItem(ref.owner, ref.repo, item, undefined, talk);
      } catch (e) {
        if (!(e instanceof SecretRejectedError)) throw e;
        const slugRef = `github:${ref.owner}/${ref.repo}#${item.number}`;
        await auditRejectionOnce(storage, e, slugRef, sourceId);
        result.counts.items_rejected++;
        result.rejected.push({ slug: slugRef, reason: e.message });
        refuse(slug, e.code, e.message);
        continue;
      }
      result.redactions += rendered.findings.length;
      try {
        await writeItem(storage, rendered, sourceId, opts, result, changed);
        settled.add(slug);
        waiting.delete(slug);
      } catch (e) {
        if (!(e instanceof OperationError)) throw e;
        const deterministic = isDeterministicRefusal(e);
        result.counts.items_failed++;
        result.failed.push({ slug, code: e.code, reason: e.message, retryable: !deterministic });
        if (deterministic) refuse(slug, e.code, e.message);
        else retryable++;
      }
    }
    for (const page of changed) {
      const r = await syncWikilinksForPage(storage, page.slug, page.body, sourceId);
      result.links_added += r.added;
    }
  }

  result.status =
    stopStatus ?? (retryable > 0 ? "partial" : result.counts.items === 0 ? "nothing_new" : "success");

  // An empty delta advances to the run's start. A full one advances to the
  // newest item seen, but never past the run's start: an item updated while the
  // run paged is picked up by the next one. The next since is the watermark
  // minus the gap-heal window, which also absorbs a clock skew smaller than it.
  const newWatermark =
    result.status === "nothing_new" ? fetchStart : maxUpdated === null ? null : earlierOf(maxUpdated, fetchStart);
  await recordRun(
    engine,
    recipeId,
    {
      provider: GITHUB_PROVIDER,
      target,
      source_id: sourceId,
      status: result.status,
      at: new Date(now()).toISOString(),
      counts: result.counts,
      error_class: result.error_class,
      http_status: result.http_status,
    },
    newWatermark,
  );
  result.watermark_after = await readWatermark(engine, recipeId);
  if (processed) {
    // A malformed element has no slug to key it by; its entry lasts until a run sees none.
    if (!refused.some((r) => r.slug === UNPARSED)) settled.add(UNPARSED);
    await updateRefused(engine, recipeId, settled, refused);
    await setRecipeState(engine, recipeId, WAITING_KEY, { items: [...waiting.values()].slice(-MAX_WAITING) });
  }

  if (changed.length > 0) {
    await logIngest(engine, {
      source_type: "connector-github",
      source_ref: target,
      pages_updated: changed.slice(0, LOG_SLUG_CAP).map((p) => p.slug),
      summary:
        `status ${result.status}, items ${result.counts.items}, written ${result.counts.pages_written}, ` +
        `unchanged ${result.counts.pages_unchanged}, rejected ${result.counts.items_rejected}, ` +
        `failed ${result.counts.items_failed}, redactions ${result.redactions}`,
      source_id: sourceId,
    });
  }
  return result;
}
