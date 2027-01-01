/**
 * GitHub as a connected account: the owner (from /admin, into a github
 * source) or a member (from /app, into her own `m-<id>-github`) pastes a
 * fine-grained personal access token, and the issues and pull requests of
 * the repositories picked for the account sync like any connector's items.
 *
 * Why a fine-grained token and not an OAuth app: an OAuth app reads a private
 * repository only with the `repo` scope, which also writes; a fine-grained
 * token is limited to the repositories and the read-only permissions its
 * owner picks on GitHub. A classic token (`ghp_`) can write wherever its user
 * can, so it is refused before GitHub is asked; so is every other credential
 * shape. A fine-grained token's permissions cannot be read back from GitHub,
 * so the docs prescribe read-only ones and this module only ever sends GET.
 *
 * Provider facts relied on (docs.github.com/rest, read 2026-12-03):
 *   - GET /user names the token's user (`login`); GET /user/repos lists the
 *     repositories it can read, paged with a `Link: rel="next"` header;
 *   - GET /repos/{owner}/{repo}/issues lists issues and pull requests, with
 *     `since` (updated at or after), `sort=updated`, `direction` and `page`;
 *   - a token has 5,000 requests an hour; x-ratelimit-remaining and
 *     x-ratelimit-reset say how many are left and when the hour resets, and a
 *     secondary limit answers 403 or 429 with Retry-After;
 *   - a conditional request (If-None-Match with the ETag of the last answer)
 *     that answers 304 is not counted against the hour;
 *   - an answer to a token that has an end date carries it in the
 *     GitHub-Authentication-Token-Expiration header (the GitHub changelog of
 *     2021-07-26). It is stored with the token at connect and kept current by
 *     each sync, so the owner hears of the end before syncing stops.
 *
 * Each picked repository is one stream. Its cursor is the newest `updated_at`
 * written, so a run asks only for what changed since, oldest first; a page
 * that does not move it (many items updated in one second) goes on by page
 * number under the same `since`. When the first page of a stream ends the
 * listing without moving the cursor, its ETag is kept, and the next run asks
 * conditionally. While a listing takes several runs (a first one, or after a
 * long pause), each run first asks what changed since the last such look
 * (`live` in the cursor, a place of its own), and then goes on with the
 * listing, which comes to those items last. Slugs carry the account's ref (accountRepoSlugBase), so the
 * owner and a member reading one repository each get their own pages, and
 * the CLI's `github/<owner>/<repo>/…` slugs stay its own.
 *
 * A repository the token can no longer read (404, 403, or a 3xx for one that
 * moved) is skipped with its reason, and the other picked repositories go on;
 * a refused token (401) parks the account for a new one.
 *
 * Deletions: a listing by update time says nothing about an issue that was
 * deleted or moved to another repository, so once in FULL_LIST_DAYS each
 * repository is listed whole, at most FULL_LIST_PAGES pages a run over the
 * account, and what the listing no longer names is asked about by its number
 * (settle-held.ts). GET /repos/{owner}/{repo}/issues/{number} answers 410 for
 * a deleted issue and 301 for one transferred to another repository; its 404
 * also stands for "no access" (GitHub REST documentation, "Get an
 * issue", read 2026-12-27), so only the first two remove a page. A renamed
 * repository redirects too, and one with its issues switched off answers 410
 * for all of them, so the repository itself has to answer first, as it is
 * named and with issues on.
 *
 * Comments and reviews (github-comments.ts) are read for an item that is new
 * or whose version changed, on the item's own page. An item settled at its
 * version is only marked as seen: nothing is asked about it, whichever release
 * stored it, unless GitHub counts another number of comments than when they
 * were read (a deleted comment); its version then names that number too. An
 * edited comment is found when GitHub moves the item's time. A page of the listing whose comments take more than TALK_REQUESTS
 * requests is given in part, up to its last item read, and the listing goes on
 * from there, in this run or the next.
 */
import type { Engine } from "../engine/interface.ts";
import type { ConnectorClient, ConnectorResponse, FetchFn } from "./client.ts";
import { ConnectorRequestError, ETAG_RE, readTextCapped } from "./client.ts";
import { classifyResponse } from "./classify.ts";
import type { ApiKeyProvider, ProviderIdentity } from "./providers.ts";
import { dedupeItems, GITHUB_API_ORIGIN, GITHUB_HEADERS, GITHUB_PROVIDER, parseRepoRef, type RepoRef } from "./github.ts";
import { countMoved, readGithubTalk, storedItems, type StoredItem } from "./github-comments.ts";
import { accountRepoSlugBase, issueSlug, parseGithubItem, pullSlug, renderItem, type GithubItem } from "./github-render.ts";
import { accountRef, refScope } from "./model.ts";
import { SecretRejectedError } from "../secret-scan.ts";
import { OUTSIDE_NEUTRALIZED } from "../fence-carry.ts";
import { getItems, holdStands, type ItemRow } from "./sync-store.ts";
import { containerOpen, proofRefusal, type ContainerVerdict, type ProofContext, type ProofVerdict } from "./settle-held.ts";
import { settledOn, type ItemBudget, type PageResult, type RefetchContext, type RefetchResult, type SyncAccount, type SyncAdapter, type SyncItem } from "./sync-engine.ts";

export const GITHUB_SERVICE = "github";
const GITHUB_WEB = "https://github.com";
/** Where a person deletes a token: a disconnect only drops Memrain's sealed copy. */
export const GITHUB_TOKENS_URL = `${GITHUB_WEB}/settings/personal-access-tokens`;
/** Where a person makes a fine-grained token: the Connect GitHub button opens it in a new tab. */
export const GITHUB_TOKEN_NEW_URL = `${GITHUB_TOKENS_URL}/new`;

/** 4,800 requests an hour at most, under the token's 5,000, with room for the person's own use of it. */
export const GITHUB_MIN_SPACING_MS = 750;
/** One run's share of the token's hour: four runs an hour leave most of it to the person and to other runs. */
export const GITHUB_REQUESTS_PER_RUN = 300;
export const DEFAULT_MAX_REPOS = 50;
const MAX_REPOS_CEILING = 500;
/** The picker lists at most this many pages of 100 repositories. */
const MAX_REPO_PAGES = 10;
const VERIFY_TIMEOUT_MS = 15_000;
const MAX_VERIFY_BODY = 64 * 1024;
const PAGE_SIZE = 100;
/** A page of 100 issues whose bodies are at GitHub's 65,536-character limit fits; anything larger is refused unread. */
const MAX_PAGE_BYTES = 32 * 1024 * 1024;
const MAX_REPO_LIST_BYTES = 4 * 1024 * 1024;
const STREAM_PREFIX = "repo:";
/** How often a repository is listed whole, to find what is no longer there. */
const FULL_LIST_DAYS = 7;
/** How far before a listing's start the look at what changed meanwhile begins. */
const LIVE_MARGIN_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
/** Requests for comments after which a page of the listing is handed over with the items read so far: about half a minute. */
const TALK_REQUESTS = 40;
/** Pages of whole listings one run reads, over all its repositories: the rest of its requests stay with what changed. */
export const FULL_LIST_PAGES = 50;

/** `github_pat_` and the token GitHub issues after it; nothing else is a fine-grained token. */
const FINE_GRAINED_RE = /^github_pat_\w{20,255}$/;
const LOGIN_RE = /^[A-Z0-9][A-Z0-9-]{0,38}$/i;

export type GithubKeyErrorCode = "key_kind" | "key_rejected" | "provider_unavailable" | "identity";

export class GithubKeyError extends Error {
  constructor(readonly code: GithubKeyErrorCode) {
    super({
      key_kind: "GitHub takes only a fine-grained personal access token (github_pat_…) here",
      key_rejected: "GitHub refused the token",
      provider_unavailable: "GitHub could not be reached to check the token; try again",
      identity: "GitHub did not say which user the token belongs to",
    }[code]);
    this.name = "GithubKeyError";
  }
}

/** Null for a fine-grained token; `key_kind` for a classic one or any other credential. */
export function refuseGithubKey(token: string): "key_kind" | null {
  return FINE_GRAINED_RE.test(token) ? null : "key_kind";
}

/** When the token ends, by the header GitHub sends with an answer to it ("2027-01-31 09:00:00 UTC", or with "+0100"); null when it names no end. */
export function githubKeyEndsAt(headers: Headers): Date | null {
  const m = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) (?:UTC|([+-]\d\d)(\d\d))$/.exec(headers.get("github-authentication-token-expiration")?.trim() ?? "");
  if (m === null) return null;
  const at = new Date(`${m[1]}T${m[2]}${m[3] === undefined ? "Z" : `${m[3]}:${m[4]}`}`);
  return Number.isFinite(at.getTime()) ? at : null;
}

/** Ask GitHub whose token this is; the login, lowercased (GitHub compares logins that way), names the account. */
export async function verifyGithubKey(ctx: { fetch: FetchFn; apiKey: string }): Promise<string | ProviderIdentity> {
  if (refuseGithubKey(ctx.apiKey) !== null) throw new GithubKeyError("key_kind");
  let res: Response;
  let text: string | null;
  try {
    res = await ctx.fetch(`${GITHUB_API_ORIGIN}/user`, {
      method: "GET",
      headers: { ...GITHUB_HEADERS, Authorization: `Bearer ${ctx.apiKey}` },
      redirect: "manual",
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
    text = await readTextCapped(res, MAX_VERIFY_BODY);
  } catch {
    throw new GithubKeyError("provider_unavailable");
  }
  const cls = classifyResponse(res.status, res.headers, text ?? "");
  if (cls === "auth_required" || cls === "forbidden") throw new GithubKeyError("key_rejected");
  if (cls !== "ok" || text === null) throw new GithubKeyError("provider_unavailable");
  let login: unknown;
  try {
    login = (JSON.parse(text) as { login?: unknown } | null)?.login;
  } catch {
    throw new GithubKeyError("provider_unavailable");
  }
  if (typeof login !== "string" || !LOGIN_RE.test(login)) throw new GithubKeyError("identity");
  const keyEndsAt = githubKeyEndsAt(res.headers);
  return keyEndsAt === null ? login.toLowerCase() : { label: login.toLowerCase(), keyEndsAt };
}

export interface GithubRepoEntry {
  full_name: string;
  private: boolean;
  archived: boolean;
}

export type GithubRepoList =
  | { ok: true; repos: GithubRepoEntry[]; complete: boolean; partial?: true }
  | { ok: false; response: ConnectorResponse };

const PAST_DEADLINE = Symbol("past deadline");

/** `work`, or PAST_DEADLINE once `ms` pass first; the request left behind finishes on its own. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | typeof PAST_DEADLINE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof PAST_DEADLINE>((resolve) => { timer = setTimeout(resolve, ms, PAST_DEADLINE); });
  work.catch(() => {});
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The repositories the client's token reads, for the picker. `complete` is
 * false past MAX_REPO_PAGES; past `deadlineMs` the pages read so far come back
 * with `partial` set, so one picker load never waits on GitHub for long.
 */
export async function listGithubRepos(client: ConnectorClient, opts: { deadlineMs?: number } = {}): Promise<GithubRepoList> {
  const repos: GithubRepoEntry[] = [];
  const started = Date.now();
  let path: string | null = `/user/repos?per_page=${PAGE_SIZE}&sort=full_name`;
  for (let page = 0; path !== null; page++) {
    if (page >= MAX_REPO_PAGES) return { ok: true, repos, complete: false };
    const left = opts.deadlineMs === undefined ? null : opts.deadlineMs - (Date.now() - started);
    if (left !== null && left <= 0) return { ok: true, repos, complete: false, partial: true };
    let res: ConnectorResponse;
    try {
      const got = client.get(path, { maxBytes: MAX_REPO_LIST_BYTES });
      const answer = left === null ? await got : await within(got, left);
      if (answer === PAST_DEADLINE) return { ok: true, repos, complete: false, partial: true };
      res = answer;
    } catch (e) {
      if (!(e instanceof ConnectorRequestError)) throw e;
      return { ok: false, response: { class: "challenge", status: 0, body: null, next: null, error: e.message } };
    }
    if (res.class !== "ok") return { ok: false, response: res };
    if (!Array.isArray(res.body)) return { ok: false, response: { class: "challenge", status: res.status, body: null, next: null, error: "repository list is not an array" } };
    for (const raw of res.body as unknown[]) {
      const o = raw !== null && typeof raw === "object" ? raw as Record<string, unknown> : {};
      const full = o["full_name"];
      if (typeof full !== "string" || parseRepoRef(full) === null) continue;
      repos.push({ full_name: full, private: o["private"] === true, archived: o["archived"] === true });
    }
    path = res.next;
  }
  return { ok: true, repos, complete: true };
}

/** How many repositories one account may sync (MEMRAIN_GITHUB_MAX_REPOS, default 50). */
export function githubMaxRepos(env: Record<string, string | undefined>): number {
  const raw = env["MEMRAIN_GITHUB_MAX_REPOS"]?.trim();
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, MAX_REPOS_CEILING) : DEFAULT_MAX_REPOS;
}

/** The repositories an account syncs: its picked ones, well-formed, once each whatever their case, up to the cap. */
export function githubAccountRepos(account: { config?: Readonly<Record<string, unknown>> }, env: Record<string, string | undefined>): RepoRef[] {
  const picked = account.config?.["repos"];
  if (!Array.isArray(picked)) return [];
  const out: RepoRef[] = [];
  const seen = new Set<string>();
  for (const entry of picked) {
    const ref = typeof entry === "string" ? parseRepoRef(entry) : null;
    if (ref === null) continue;
    const key = `${ref.owner}/${ref.repo}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out.slice(0, githubMaxRepos(env));
}

function repoStream(ref: RepoRef): string {
  return `${STREAM_PREFIX}${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}`;
}

interface RepoCursor {
  /** The newest updated_at written; the next listing starts there. */
  since: string | null;
  /** The page under `since` to read next (more than 1 only while a page did not move `since`). */
  page: number;
  /** The ETag of the first page under `since` when it ended the listing. */
  etag: string | null;
  /** When the repository was last listed whole (its first listing counts); null for a cursor from before this was kept. */
  listedAt?: string | null;
  /** The whole listing under way: when it began, and its own place. */
  full?: { began: string; since: string | null; page: number };
  /** While the listing by changes takes several runs: the place of the look at the newest ones. */
  live?: { since: string; page: number };
}

const isoOrNull = (v: unknown): string | null => typeof v === "string" && Number.isFinite(Date.parse(v)) ? v : null;
const pageOf = (v: unknown): number => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 10_000 ? v : 1;

function parseRepoCursor(cursor: string | null, now: number): RepoCursor {
  const fresh: RepoCursor = { since: null, page: 1, etag: null, listedAt: new Date(now).toISOString() };
  if (cursor === null) return fresh;
  try {
    const v = JSON.parse(cursor) as { since?: unknown; page?: unknown; etag?: unknown; listedAt?: unknown; full?: { began?: unknown; since?: unknown; page?: unknown } | null; live?: { since?: unknown; page?: unknown } | null };
    const live = isoOrNull(v.live?.since);
    const etag = typeof v.etag === "string" && ETAG_RE.test(v.etag) ? v.etag : null;
    const began = isoOrNull(v.full?.began);
    return {
      since: isoOrNull(v.since), page: pageOf(v.page), etag, listedAt: isoOrNull(v.listedAt),
      ...(began === null ? {} : { full: { began, since: isoOrNull(v.full!.since), page: pageOf(v.full!.page) } }),
      ...(live === null ? {} : { live: { since: live, page: pageOf(v.live!.page) } }),
    };
  } catch {
    return fresh;
  }
}

function serializeRepoCursor(c: RepoCursor): string {
  return JSON.stringify({
    v: 1, since: c.since, page: c.page, ...(c.etag === null ? {} : { etag: c.etag }), ...(c.listedAt ? { listedAt: c.listedAt } : {}), ...(c.full ? { full: c.full } : {}), ...(c.live ? { live: c.live } : {}),
  });
}

/** Where a listing by update time goes on after a page: from its newest item, or, when that is where it began, on the page's next one. */
function nextPlace(at: { since: string | null; page: number }, newest: string | null, full: boolean): { since: string | null; page: number; moved: boolean } {
  return newest !== null && (at.since === null || Date.parse(newest) > Date.parse(at.since))
    ? { since: newest, page: 1, moved: true }
    // A finished listing starts over at its first page: one of the items that share the time may have moved on since.
    : { since: at.since, page: full ? at.page + 1 : 1, moved: false };
}

const itemId = (repo: RepoRef, number: number): string => `${repo.owner}/${repo.repo}#${number}`.toLowerCase();

function issuesSincePath(ref: RepoRef, since: string | null, perPage: number, page: number): string {
  const q = new URLSearchParams({ state: "all", sort: "updated", direction: "asc", per_page: String(perPage) });
  if (since !== null) q.set("since", since);
  if (page > 1) q.set("page", String(page));
  return `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/issues?${q.toString()}`;
}

/** One page of a stream's listing per call; see the module comment. */
export function githubAdapter(account: SyncAccount, ctx: { env: NodeJS.ProcessEnv; now?: () => number; engine?: Engine }): SyncAdapter {
  const now = ctx.now ?? Date.now;
  /** Streams whose changes this run has read to the end: only then does a whole listing go on. */
  const upToDate = new Set<string>();
  let fullPages = 0;
  /** Streams whose newest changes this run read apart from the listing, or whose listing it began. */
  const newestRead = new Set<string>();
  /** Where the look at the newest changes goes on, when this run still owes one. */
  const newestPlace = (stream: string, cursor: string | null): RepoCursor["live"] | null =>
    newestRead.has(stream) ? null : parseRepoCursor(cursor, now()).live ?? null;
  /** The look's first place, for a listing with more to come after `since`. */
  const newestFrom = (stream: string, cursor: string | null, since: string | null): RepoCursor["live"] => {
    const dayAgo = now() - DAY_MS;
    // Days behind on a cursor that kept no look: one begun by an earlier release, or a long pause. This run looks too.
    const late = cursor !== null && since !== null && Date.parse(since) < dayAgo;
    if (!late) newestRead.add(stream);
    return { since: new Date(late ? dayAgo : now() - LIVE_MARGIN_MS).toISOString(), page: 1 };
  };
  const ref = accountRef(account.accountLabel ?? "", GITHUB_PROVIDER, refScope(account.config));
  const repos = new Map(githubAccountRepos(account, ctx.env).map((r) => [repoStream(r), r]));

  const slugOf = (repo: RepoRef, item: GithubItem): string => {
    const base = accountRepoSlugBase(ref, repo.owner, repo.repo);
    return item.is_pull_request ? pullSlug(base, item.number) : issueSlug(base, item.number);
  };
  const pagesOf = (repo: RepoRef, items: readonly (GithubItem | null)[]): Promise<Map<string, StoredItem>> => ctx.engine === undefined
    ? Promise.resolve(new Map())
    : storedItems(ctx.engine, account.sourceId, items.flatMap((i) => (i === null ? [] : [slugOf(repo, i)])));

  /**
   * The items of one page of the listing, each new or changed one with its comments; the settled ones are only in `seen`.
   * `rest`: the page was given up before its end, and `newest` is the newest item's before it; `stopped` is the answer
   * that ended it; `fresh`: it holds an item that was not settled or held before.
   */
  const itemsOf = async (client: ConnectorClient, repo: RepoRef, stream: string, raw: readonly unknown[], held = false): Promise<{ items: SyncItem[]; seen: string[]; newest: string | null; rest: boolean; stopped: ConnectorResponse | null; fresh: boolean }> => {
    const base = accountRepoSlugBase(ref, repo.owner, repo.repo);
    const items: SyncItem[] = [];
    const seen: string[] = [];
    let newest: string | null = null;
    const elements = dedupeItems(raw).map(parseGithubItem);
    const rows: Map<string, ItemRow> = ctx.engine === undefined || held
      ? new Map()
      : await getItems(ctx.engine, account.id, elements.filter((i) => i !== null).map((i) => itemId(repo, i.number)));
    const pages = await pagesOf(repo, elements);
    let asked = 0;
    let fresh = false;
    for (const [i, item] of elements.entries()) {
      if (item === null) {
        items.push({ externalId: `${stream}#invalid-${i}`, version: null, failure: { code: "invalid_item", message: "list element is not an issue", holdNow: true } });
        continue;
      }
      const externalId = itemId(repo, item.number);
      const read = (): void => {
        if (newest === null || Date.parse(item.updated_at) > Date.parse(newest)) newest = item.updated_at;
      };
      const slug = slugOf(repo, item);
      const row = rows.get(externalId);
      const counted = `${item.updated_at} comments=${item.comments}`;
      const version = countMoved(pages.get(slug), item) || row?.external_version === counted ? counted : item.updated_at;
      if (row !== undefined && row.external_version === version) {
        const reason = row.held_reason;
        const standing = holdStands(row, now());
        if (settledOn(row, slug)) {
          read();
          seen.push(externalId);
          continue;
        }
        // Held at this version: named without its comments, and the engine leaves its hold as it is.
        if (standing) {
          read();
          items.push({ externalId, version, failure: { code: reason!, message: "the item is held at this version", holdNow: true } });
          continue;
        }
      }
      if (asked >= TALK_REQUESTS) return { items, seen, newest, rest: true, stopped: null, fresh };
      const got = await readGithubTalk(client, repo.owner, repo.repo, item, pages.get(slug)?.kept);
      asked += got.requests;
      if (!got.ok) {
        const { response } = got;
        if (response.class === "rate_limited" || response.class === "auth_required") return { items, seen, newest, rest: true, stopped: response, fresh };
        // This item's alone, and it is tried again: its stored page stays as it is until then.
        read();
        fresh = true;
        items.push({ externalId, version, failure: { code: "comments_failed", message: response.error ?? "its comments could not be read" } });
        if (got.own) continue;
        // The page ends at it: when GitHub is down, one item says so and not a hundred.
        return { items, seen, newest, rest: true, stopped: response, fresh };
      }
      fresh = true;
      read();
      let rendered;
      try {
        rendered = renderItem(repo.owner, repo.repo, item, base, got.talk);
      } catch (e) {
        if (!(e instanceof SecretRejectedError)) throw e;
        items.push({ externalId, version, failure: { code: e.code, message: e.message, holdNow: true } });
        continue;
      }
      items.push({
        externalId,
        version,
        slug: rendered.slug,
        type: rendered.type,
        title: rendered.title,
        body: rendered.body,
        truth: {
          ...rendered.truth,
          origin: "connector",
          connector: GITHUB_SERVICE,
          trust: "untrusted",
          account: ref,
          external_id: externalId,
          [OUTSIDE_NEUTRALIZED]: 1,
        },
      });
    }
    return { items, seen, newest, rest: false, stopped: null, fresh };
  };
  /** The answer that ends the whole run, not one item: GitHub asks to wait, or refuses the token. What was read before it is stored first. */
  const endsRun = (stopped: ConnectorResponse | null): { stopped: ConnectorResponse; spent: true } | Record<string, never> =>
    stopped !== null && (stopped.class === "rate_limited" || stopped.class === "auth_required") ? { stopped, spent: true } : {};

  /** The picked repository and number an item id names; `repo` is undefined for one no longer picked, null for no item id. */
  const named = (externalId: string): { repo: RepoRef | undefined; number: string } | null => {
    const [, name, number] = /^([^#]+)#(\d+)$/.exec(externalId) ?? [];
    return name === undefined ? null : { repo: repos.get(`${STREAM_PREFIX}${name}`), number: number! };
  };
  const repoPath = (repo: RepoRef) => `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;
  const askIssue = (client: ConnectorClient, repo: RepoRef, number: string) => client.get(`${repoPath(repo)}/issues/${number}`, { maxBytes: MAX_PAGE_BYTES });

  /**
   * The changes are read to the end. A repository due its whole listing goes
   * on with it, as far as this run's share of pages allows; else the stream
   * is done.
   */
  const afterChanges = (stream: string, state: RepoCursor, checkpoint: string | null): Extract<PageResult, { ok: true }> => {
    upToDate.add(stream);
    const due = state.full !== undefined || !state.listedAt || now() - Date.parse(state.listedAt) >= FULL_LIST_DAYS * DAY_MS;
    if (!due || fullPages >= FULL_LIST_PAGES) return { ok: true, items: [], checkpoint, done: true };
    return { ok: true, items: [], done: false, checkpoint: serializeRepoCursor({ ...state, full: state.full ?? { began: new Date(now()).toISOString(), since: null, page: 1 } }) };
  };

  /**
   * One page of a whole listing: its items are only marked as still there, and what it never named waits to be asked about.
   * One whose comments GitHub counts otherwise now is read again, as far as one page's share of requests goes; the next
   * whole listing finds the rest.
   */
  const fullPage = async (client: ConnectorClient, repo: RepoRef, state: RepoCursor, full: NonNullable<RepoCursor["full"]>): Promise<PageResult> => {
    fullPages++;
    const res = await client.get(issuesSincePath(repo, full.since, PAGE_SIZE, full.page), { maxBytes: MAX_PAGE_BYTES });
    // Access went away meanwhile: the next run's look for changes says so.
    if (res.class === "forbidden") return { ok: true, items: [], checkpoint: null, done: true };
    if (res.class !== "ok") return { ok: false, response: res };
    if (!Array.isArray(res.body)) return { ok: false, response: { class: "challenge", status: res.status, body: null, next: null, error: "issue list is not an array" } };
    const listed = (res.body as unknown[]).map(parseGithubItem).filter((i) => i !== null);
    const pages = await pagesOf(repo, listed);
    const moved = (res.body as unknown[]).filter((raw) => {
      const i = parseGithubItem(raw);
      return i !== null && countMoved(pages.get(slugOf(repo, i)), i);
    });
    const { items, stopped } = await itemsOf(client, repo, repoStream(repo), moved);
    const ends = endsRun(stopped);
    // The same page again next run: what it read by then is settled.
    if (ends.stopped !== undefined) return { ok: true, items, checkpoint: null, done: false, ...ends };
    const seen = listed.map((i) => itemId(repo, i.number));
    const more = res.body.length >= PAGE_SIZE;
    if (!more) {
      return {
        ok: true, items, seen, done: true,
        checkpoint: serializeRepoCursor({ since: state.since, page: state.page, etag: state.etag, listedAt: full.began }),
        reconcile: { prefix: `${repo.owner}/${repo.repo}#`.toLowerCase(), unseenSince: full.began },
      };
    }
    const newest = listed.reduce<string | null>((a, i) => a === null || Date.parse(i.updated_at) > Date.parse(a) ? i.updated_at : a, null);
    const { since, page } = nextPlace(full, newest, more);
    return { ok: true, items, seen, done: fullPages >= FULL_LIST_PAGES, checkpoint: serializeRepoCursor({ ...state, full: { began: full.began, since, page } }) };
  };

  return {
    containerKey: ({ externalId }: ProofContext): string => externalId.split("#")[0]!,
    proveContainer: async ({ client, externalId }: ProofContext): Promise<ContainerVerdict> => {
      const repo = named(externalId)?.repo;
      // Not picked any more: proveGone answers without asking.
      if (repo === undefined) return { verdict: "open" };
      const res = await client.get(repoPath(repo), { maxBytes: MAX_VERIFY_BODY });
      if (res.class === "ok" && (res.body as { has_issues?: unknown } | null)?.has_issues !== true) return { verdict: "postponed", why: "issues_off" };
      return containerOpen(res);
    },
    proveGone: async ({ client, externalId }: ProofContext): Promise<ProofVerdict> => {
      const item = named(externalId);
      if (item?.repo === undefined) return { verdict: "no_access" };
      const res = await askIssue(client, item.repo, item.number);
      if (res.class === "ok") return { verdict: "alive" };
      // Read before proofRefusal, which takes a redirect for no answer.
      if (res.status === 301) return { verdict: "gone" };
      return proofRefusal(res) ?? (res.status === 410 ? { verdict: "gone" } : { verdict: "no_access" });
    },
    /** One held issue or pull request by its number. */
    refetch: async ({ client, externalId }: RefetchContext): Promise<RefetchResult | null> => {
      const held = named(externalId);
      if (held === null) return null;
      const repo = held.repo;
      if (repo === undefined) return { kind: "released" };
      const res = await askIssue(client, repo, held.number);
      // Deleted, or transferred: it waits for the proof like any other missing item.
      if (res.status === 410 || res.status === 301) return { kind: "missing" };
      if (res.class !== "ok") return { kind: "failed", response: res };
      const { items: [item], stopped } = await itemsOf(client, repo, repoStream(repo), [res.body], true);
      if (stopped !== null) return { kind: "failed", response: stopped };
      if (item?.externalId !== externalId) return { kind: "failed", response: { class: "challenge", status: res.status, body: null, next: null, error: "unexpected issue response" } };
      return { kind: "item", item };
    },
    streams: () => [...repos.keys()],
    // One repository with more changes than a run's requests must not keep the others from their news.
    longestWaitingFirst: true,
    loadsOld: (stream, cursor) => (newestPlace(stream, cursor) === null ? undefined : false),
    page: async ({ client, stream, cursor, budget }: { client: ConnectorClient; stream: string; cursor: string | null; budget?: ItemBudget }): Promise<PageResult> => {
      const repo = repos.get(stream);
      if (repo === undefined) return { ok: true, items: [], checkpoint: null, done: true };
      const state = parseRepoCursor(cursor, now());
      if (state.full !== undefined && upToDate.has(stream)) return fullPage(client, repo, state, state.full);
      const perPage = Math.max(1, Math.min(PAGE_SIZE, budget?.perRun ?? PAGE_SIZE));
      const look = newestPlace(stream, cursor);
      const at = look ?? state;
      const conditional = look === null && state.etag !== null && state.page === 1;
      const res = await client.get(issuesSincePath(repo, at.since, perPage, at.page), {
        conditional: true,
        maxBytes: MAX_PAGE_BYTES,
        ...(conditional ? { headers: { "If-None-Match": state.etag! } } : {}),
      });
      if (res.class === "ok" && res.notModified === true) return afterChanges(stream, state, cursor);
      if (res.class === "forbidden") {
        // This repository only: the token cannot read it now. Skipped with its reason, and the stream stays where it
        // was, so it reads on from there once access is back.
        const why = res.status === 404
          ? "GitHub does not show this repository to the token: give the token access to it, or untick it"
          : res.status >= 300 && res.status < 400
            ? "the repository moved or was renamed: pick it again"
            : `GitHub refused to list this repository (HTTP ${res.status})`;
        return {
          ok: true, done: false, spent: true, checkpoint: null,
          items: [{ externalId: `${stream}:access`, version: `http-${res.status}`, skipped: { code: "repo_unavailable", message: why } }],
        };
      }
      if (res.class !== "ok") return { ok: false, response: res };
      if (!Array.isArray(res.body)) {
        return { ok: false, response: { class: "challenge", status: res.status, body: null, next: null, error: "issue list is not an array" } };
      }
      const raw = res.body as unknown[];
      const { items, seen, newest, rest, stopped, fresh } = await itemsOf(client, repo, stream, raw);
      // Nothing of this page is new, so asking again from here would give the same one.
      if (stopped !== null && !fresh) return { ok: false, response: stopped };
      const full = rest || raw.length >= perPage;
      const place = nextPlace(at, newest, full);
      const { since, moved } = place;
      // Given in part without getting past its first second: the same page goes on with the items not read yet.
      const page = rest && !moved ? at.page : place.page;
      if (look !== null) {
        if (!full) newestRead.add(stream);
        return { ok: true, items, seen, checkpoint: serializeRepoCursor({ ...state, live: { since: since!, page } }), done: false, ...endsRun(stopped) };
      }
      const live = full ? state.live ?? newestFrom(stream, cursor, since) : undefined;
      const next: RepoCursor = { ...state, since, page, etag: null, live };
      const done = !full;
      // The next run asks for exactly this first page again: its ETag answers 304 while nothing changed.
      if (done && !moved && state.page === 1 && res.etag !== undefined) next.etag = res.etag;
      return done
        ? { ...afterChanges(stream, next, serializeRepoCursor(next)), items, seen }
        : { ok: true, items, seen, checkpoint: serializeRepoCursor(next), done, ...endsRun(stopped) };
    },
  };
}

export function githubProvider(opts: { requestsPerRun?: number } = {}): ApiKeyProvider {
  return {
    id: GITHUB_PROVIDER,
    services: { [GITHUB_SERVICE]: { scopes: [], sourceKinds: ["github"], history: "all" } },
    refuseKey: refuseGithubKey,
    verifyKey: verifyGithubKey,
    oneAccountPerLogin: true,
    consentUrls: [GITHUB_TOKENS_URL],
    sync: {
      apiOrigin: GITHUB_API_ORIGIN,
      limits: { minSpacingMs: GITHUB_MIN_SPACING_MS },
      headers: GITHUB_HEADERS,
      keyBudget: { requestsPerRun: opts.requestsPerRun ?? GITHUB_REQUESTS_PER_RUN },
      keyEndsAt: githubKeyEndsAt,
      adapter: (account, ctx) => githubAdapter(account, ctx),
    },
  };
}
