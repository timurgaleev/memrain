/**
 * The GitHub repository picker's listings, per connected account, for the
 * process: one listing in flight per account, kept a short while, forgotten
 * when the account's token changes or its member is disabled or leaves.
 */
import type { GithubRepoList } from "./github-account.ts";

const REPO_CACHE_TTL_MS = 2 * 60_000;
export const REPO_LIST_DEADLINE_MS = 30_000;
const REPO_CACHE_MAX = 1000;

/**
 * Each GitHub account's repository listing: loads of one account at once
 * share one listing in flight, a whole listing is kept REPO_CACHE_TTL_MS, and
 * one listing gives up after its deadline with what it read. A new token or a
 * disconnect forgets the account, and a listing still in flight for the old
 * token is then never kept.
 */
export class RepoListCache {
  private readonly entries = new Map<string, { at: number; value: GithubRepoList }>();
  private readonly inflight = new Map<string, Promise<GithubRepoList>>();
  private readonly generation = new Map<string, number>();
  private readonly ttlMs: number;
  readonly deadlineMs: number;
  private readonly now: () => number;

  constructor(opts: { ttlMs?: number; deadlineMs?: number; now?: () => number } = {}) {
    this.ttlMs = opts.ttlMs ?? REPO_CACHE_TTL_MS;
    this.deadlineMs = opts.deadlineMs ?? REPO_LIST_DEADLINE_MS;
    this.now = opts.now ?? Date.now;
  }

  list(accountId: string, run: (deadlineMs: number) => Promise<GithubRepoList>): Promise<GithubRepoList> {
    const hit = this.entries.get(accountId);
    if (hit && this.now() - hit.at < this.ttlMs) return Promise.resolve(hit.value);
    const pending = this.inflight.get(accountId);
    if (pending) return pending;
    const gen = this.generation.get(accountId) ?? 0;
    const p = run(this.deadlineMs).then((value) => {
      if (value.ok && value.partial !== true && (this.generation.get(accountId) ?? 0) === gen) {
        if (this.entries.size >= REPO_CACHE_MAX) this.entries.delete(this.entries.keys().next().value!);
        this.entries.set(accountId, { at: this.now(), value });
      }
      return value;
    }).finally(() => {
      if (this.inflight.get(accountId) === p) this.inflight.delete(accountId);
    });
    this.inflight.set(accountId, p);
    return p;
  }

  forget(accountId: string): void {
    this.entries.delete(accountId);
    this.inflight.delete(accountId);
    this.generation.set(accountId, (this.generation.get(accountId) ?? 0) + 1);
    if (this.generation.size > REPO_CACHE_MAX) this.generation.delete(this.generation.keys().next().value!);
  }
}

export const sharedRepoListCache = new RepoListCache();

/** Forget the listings of these accounts (a member's disable, handover or erase). */
export function forgetRepoLists(accountIds: readonly string[]): void {
  for (const id of accountIds) sharedRepoListCache.forget(id);
}
