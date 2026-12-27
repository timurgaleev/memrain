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
 *     that answers 304 is not counted against the hour.
 *
 * Each picked repository is one stream. Its cursor is the newest `updated_at`
 * written, so a run asks only for what changed since, oldest first; a page
 * that does not move it (many items updated in one second) goes on by page
 * number under the same `since`. When the first page of a stream ends the
 * listing without moving the cursor, its ETag is kept, and the next run asks
 * conditionally. Slugs carry the account's ref (accountRepoSlugBase), so the
 * owner and a member reading one repository each get their own pages, and
 * the CLI's `github/<owner>/<repo>/…` slugs stay its own.
 *
 * A repository the token can no longer read (404, 403, or a 3xx for one that
 * moved) is skipped with its reason, and the other picked repositories go on;
 * a refused token (401) parks the account for a new one.
 *
 * No deletions: GitHub's listing says nothing about an issue that was deleted
 * or moved to another repository, so this source reports none, never takes an
 * item for missing, and has nothing to prove (no proveGone). An issue deleted
 * there keeps its page here.
 */
import type { ConnectorClient, ConnectorResponse, FetchFn } from "./client.ts";
import { ConnectorRequestError, ETAG_RE, readTextCapped } from "./client.ts";
import { classifyResponse } from "./classify.ts";
import type { ApiKeyProvider } from "./providers.ts";
import { dedupeItems, GITHUB_API_ORIGIN, GITHUB_HEADERS, GITHUB_PROVIDER, parseRepoRef, type RepoRef } from "./github.ts";
import { accountRepoSlugBase, parseGithubItem, renderItem } from "./github-render.ts";
import { accountRef, refScope } from "./model.ts";
import { SecretRejectedError } from "../secret-scan.ts";
import { OUTSIDE_NEUTRALIZED } from "../fence-carry.ts";
import type { ItemBudget, PageResult, RefetchContext, RefetchResult, SyncAccount, SyncAdapter, SyncItem } from "./sync-engine.ts";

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

/** `github_pat_` and the token GitHub issues after it; nothing else is a fine-grained token. */
const FINE_GRAINED_RE = /^github_pat_[A-Za-z0-9_]{20,255}$/;
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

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

/** Ask GitHub whose token this is; the login, lowercased (GitHub compares logins that way), names the account. */
export async function verifyGithubKey(ctx: { fetch: FetchFn; apiKey: string }): Promise<string> {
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
  return login.toLowerCase();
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
  const late = new Promise<typeof PAST_DEADLINE>((resolve) => { timer = setTimeout(() => resolve(PAST_DEADLINE), ms); });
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
}

function parseRepoCursor(cursor: string | null): RepoCursor {
  const fresh: RepoCursor = { since: null, page: 1, etag: null };
  if (cursor === null) return fresh;
  try {
    const v = JSON.parse(cursor) as { since?: unknown; page?: unknown; etag?: unknown };
    const since = typeof v.since === "string" && Number.isFinite(Date.parse(v.since)) ? v.since : null;
    const page = typeof v.page === "number" && Number.isInteger(v.page) && v.page >= 1 && v.page <= 10_000 ? v.page : 1;
    const etag = typeof v.etag === "string" && ETAG_RE.test(v.etag) ? v.etag : null;
    return { since, page, etag };
  } catch {
    return fresh;
  }
}

function serializeRepoCursor(c: RepoCursor): string {
  return JSON.stringify({ v: 1, since: c.since, page: c.page, ...(c.etag === null ? {} : { etag: c.etag }) });
}

function issuesSincePath(ref: RepoRef, since: string | null, perPage: number, page: number): string {
  const q = new URLSearchParams({ state: "all", sort: "updated", direction: "asc", per_page: String(perPage) });
  if (since !== null) q.set("since", since);
  if (page > 1) q.set("page", String(page));
  return `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/issues?${q.toString()}`;
}

/** One page of a stream's listing per call; see the module comment. */
export function githubAdapter(account: SyncAccount, ctx: { env: NodeJS.ProcessEnv }): SyncAdapter {
  const ref = accountRef(account.accountLabel ?? "", GITHUB_PROVIDER, refScope(account.config));
  const repos = new Map(githubAccountRepos(account, ctx.env).map((r) => [repoStream(r), r]));

  const itemsOf = (repo: RepoRef, stream: string, raw: readonly unknown[]): { items: SyncItem[]; newest: string | null } => {
    const base = accountRepoSlugBase(ref, repo.owner, repo.repo);
    const items: SyncItem[] = [];
    let newest: string | null = null;
    for (const [i, element] of dedupeItems(raw).entries()) {
      const item = parseGithubItem(element);
      if (item === null) {
        items.push({ externalId: `${stream}#invalid-${i}`, version: null, failure: { code: "invalid_item", message: "list element is not an issue", holdNow: true } });
        continue;
      }
      if (newest === null || Date.parse(item.updated_at) > Date.parse(newest)) newest = item.updated_at;
      const externalId = `${repo.owner}/${repo.repo}#${item.number}`.toLowerCase();
      let rendered;
      try {
        rendered = renderItem(repo.owner, repo.repo, item, base);
      } catch (e) {
        if (!(e instanceof SecretRejectedError)) throw e;
        items.push({ externalId, version: item.updated_at, failure: { code: e.code, message: e.message, holdNow: true } });
        continue;
      }
      items.push({
        externalId,
        version: item.updated_at,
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
    return { items, newest };
  };

  return {
    /** One held issue or pull request by its number. */
    refetch: async ({ client, externalId }: RefetchContext): Promise<RefetchResult | null> => {
      const [, name, number] = /^([^#]+)#(\d+)$/.exec(externalId) ?? [];
      if (name === undefined) return null;
      const repo = repos.get(`${STREAM_PREFIX}${name}`);
      if (repo === undefined) return { kind: "released" };
      const res = await client.get(`/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/issues/${number}`, { maxBytes: MAX_PAGE_BYTES });
      if (res.class !== "ok") return { kind: "failed", response: res };
      const item = itemsOf(repo, repoStream(repo), [res.body]).items[0];
      if (item?.externalId !== externalId) return { kind: "failed", response: { class: "challenge", status: res.status, body: null, next: null, error: "unexpected issue response" } };
      return { kind: "item", item };
    },
    streams: () => [...repos.keys()],
    page: async ({ client, stream, cursor, budget }: { client: ConnectorClient; stream: string; cursor: string | null; budget?: ItemBudget }): Promise<PageResult> => {
      const repo = repos.get(stream);
      if (repo === undefined) return { ok: true, items: [], checkpoint: null, done: true };
      const state = parseRepoCursor(cursor);
      const perPage = Math.max(1, Math.min(PAGE_SIZE, budget?.perRun ?? PAGE_SIZE));
      const conditional = state.etag !== null && state.page === 1;
      const res = await client.get(issuesSincePath(repo, state.since, perPage, state.page), {
        conditional: true,
        maxBytes: MAX_PAGE_BYTES,
        ...(conditional ? { headers: { "If-None-Match": state.etag! } } : {}),
      });
      if (res.class === "ok" && res.notModified === true) return { ok: true, items: [], checkpoint: cursor, done: true };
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
      const { items, newest } = itemsOf(repo, stream, raw);
      const full = raw.length >= perPage;
      const moved = newest !== null && (state.since === null || Date.parse(newest) > Date.parse(state.since));
      const next: RepoCursor = moved
        ? { since: newest, page: 1, etag: null }
        // A finished listing starts over at its first page: one of the items that share the time may have moved on since.
        : { since: state.since, page: full ? state.page + 1 : 1, etag: null };
      const done = !full;
      // The next run asks for exactly this first page again: its ETag answers 304 while nothing changed.
      if (done && !moved && state.page === 1 && res.etag !== undefined) next.etag = res.etag;
      return { ok: true, items, checkpoint: serializeRepoCursor(next), done };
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
      adapter: (account, ctx) => githubAdapter(account, ctx),
    },
  };
}
