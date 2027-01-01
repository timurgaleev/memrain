/**
 * A fake GitHub REST API for the connected-account tests: one or more tokens,
 * each with its login and the repositories it reads, answering GET /user,
 * GET /user/repos (paged) and GET /repos/:owner/:repo/issues (sorted by
 * update, `since` inclusive, paged by `page`, with an ETag a conditional
 * request matches), GET /repos/:owner/:repo and one issue by its number. Every request is recorded with its method, so a test can
 * assert nothing but reads was sent. No request leaves the process.
 */
import { createHash } from "node:crypto";
import type { FetchFn } from "../../src/core/connectors/client.ts";

export const GITHUB_API = ["https://api", "github", "com"].join(".");

/** Fine-grained and classic token shapes, assembled at run time and plainly fake. */
export const fineToken = (who: string) => ["github", "pat", `TESTONLY${who.toUpperCase()}`.padEnd(30, "0")].join("_");
export const CLASSIC_TOKEN = ["ghp", "TESTONLY".padEnd(36, "0")].join("_");

export interface FakeIssue {
  number: number;
  title: string;
  body?: string;
  updated_at: string;
  pull?: boolean;
  /** What people wrote under it, as GitHub's three lists hold it. */
  comments?: unknown[];
  reviews?: unknown[];
  lineComments?: unknown[];
}

export interface FakeToken {
  login: string;
  /** owner/repo → its issues; a repository missing here answers 404 for this token. */
  repos: Record<string, FakeIssue[]>;
  /** Extra repositories /user/repos lists, by full name. */
  listed?: string[];
  /** When the token ends, as GitHub's header words it. */
  ends?: string;
}

export interface GithubCall {
  method: string;
  path: string;
  token: string | null;
  ifNoneMatch: string | null;
}

export interface GithubWorld {
  tokens: Record<string, FakeToken>;
  calls: GithubCall[];
  /** Answers the next requests in order before the world does (a secondary limit, a 502). */
  inject?: Response[];
  /** What GitHub answers for an issue that is not in its repository, by `owner/repo#n` (404 when it names none). */
  left?: Record<string, 301 | 410>;
  /** Repositories (owner/repo) that answer a redirect for themselves and all they hold: renamed. */
  renamed?: string[];
  /** Status a comment or review list answers with, by `owner/repo#n/<comments|reviews|lines>`, or from its page 2 on with `@2` after it. */
  talkStatus?: Record<string, number>;
  /** The Retry-After those answers carry. */
  retryAfter?: string;
}

function issueJson(owner: string, repo: string, i: FakeIssue) {
  return {
    number: i.number,
    title: i.title,
    body: i.body ?? `Body of ${owner}/${repo}#${i.number}`,
    state: "open",
    user: { login: "reporter" },
    labels: [],
    created_at: "2026-01-01T00:00:00Z",
    updated_at: i.updated_at,
    closed_at: null,
    comments: i.comments?.length ?? 0,
    ...(i.pull ? { pull_request: { merged_at: null } } : {}),
  };
}

const etagOf = (body: string) => `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"`;

export function githubFetch(world: GithubWorld): FetchFn {
  const answer = answerOf(world);
  return async (raw, init) => {
    const res = await answer(raw, init);
    const token = new Headers(init.headers).get("authorization")?.slice(7) ?? "";
    const ends = world.tokens[token]?.ends;
    if (ends !== undefined) res.headers.set("GitHub-Authentication-Token-Expiration", ends);
    return res;
  };
}

function answerOf(world: GithubWorld): FetchFn {
  return async (raw, init) => {
    const url = new URL(raw);
    const headers = new Headers(init.headers);
    const auth = headers.get("authorization");
    const token = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
    world.calls.push({ method: init.method ?? "GET", path: `${url.pathname}${url.search}`, token, ifNoneMatch: headers.get("if-none-match") });
    if (url.origin !== GITHUB_API) return new Response("wrong host", { status: 400 });
    if ((init.method ?? "GET") !== "GET") return Response.json({ message: "Not Found" }, { status: 404 });
    const injected = world.inject?.shift();
    if (injected) return injected;
    const who = token === null ? undefined : world.tokens[token];
    if (!who) return Response.json({ message: "Bad credentials" }, { status: 401 });

    if (url.pathname === "/user") return Response.json({ login: who.login, id: 1, type: "User" });

    if (url.pathname === "/user/repos") {
      const names = [...new Set([...Object.keys(who.repos), ...(who.listed ?? [])])].sort();
      const per = Number(url.searchParams.get("per_page") ?? "30");
      const page = Number(url.searchParams.get("page") ?? "1");
      const slice = names.slice((page - 1) * per, page * per);
      const more = page * per < names.length;
      const next = new URL(url);
      next.searchParams.set("page", String(page + 1));
      return Response.json(
        slice.map((full) => ({ full_name: full, private: full.includes("private"), archived: false })),
        more ? { headers: { link: `<${next.toString()}>; rel="next"` } } : {},
      );
    }

    const talk = /^\/repos\/([^/]+\/[^/]+)\/(issues|pulls)\/(\d+)\/(comments|reviews)$/.exec(url.pathname);
    if (talk) {
      const list = talk[4] === "reviews" ? "reviews" : talk[2] === "pulls" ? "lines" : "comments";
      const item = who.repos[talk[1]!]?.find((i) => i.number === Number(talk[3]));
      const key = `${talk[1]}#${talk[3]}/${list}`;
      const status = item === undefined ? 404 : world.talkStatus?.[key] ?? world.talkStatus?.[`${key}@${url.searchParams.get("page") ?? "1"}`];
      if (status !== undefined) return Response.json({ message: "no" }, { status, headers: world.retryAfter === undefined ? {} : { "retry-after": world.retryAfter } });
      const all = (list === "reviews" ? item!.reviews : list === "lines" ? item!.lineComments : item!.comments) ?? [];
      const per = Number(url.searchParams.get("per_page") ?? "30");
      const page = Number(url.searchParams.get("page") ?? "1");
      const next = new URL(url);
      next.searchParams.set("page", String(page + 1));
      return Response.json(all.slice((page - 1) * per, page * per), page * per < all.length ? { headers: { link: `<${next.toString()}>; rel="next"` } } : {});
    }

    const one = /^\/repos\/([^/]+\/[^/]+)(?:\/issues\/(\d+))?$/.exec(url.pathname);
    if (one) {
      const full = one[1]!;
      if (world.renamed?.includes(full)) return Response.json({ message: "Moved Permanently" }, { status: 301, headers: { location: `${GITHUB_API}/repositories/1` } });
      const held = who.repos[full];
      if (held === undefined) return Response.json({ message: "Not Found" }, { status: 404 });
      if (one[2] === undefined) return Response.json({ full_name: full, has_issues: true });
      const found = held.find((i) => i.number === Number(one[2]));
      if (found !== undefined) return Response.json(issueJson(...full.split("/") as [string, string], found));
      const status = world.left?.[`${full}#${one[2]}`] ?? 404;
      return Response.json({ message: status === 410 ? "This issue was deleted" : status === 301 ? "Moved Permanently" : "Not Found" }, { status });
    }

    const m = /^\/repos\/([^/]+)\/([^/]+)\/issues$/.exec(url.pathname);
    if (m) {
      const full = Object.keys(who.repos).find((k) => k.toLowerCase() === `${m[1]}/${m[2]}`.toLowerCase());
      if (full === undefined) return Response.json({ message: "Not Found" }, { status: 404 });
      const [owner, repo] = full.split("/") as [string, string];
      const since = url.searchParams.get("since");
      const per = Number(url.searchParams.get("per_page") ?? "30");
      const page = Number(url.searchParams.get("page") ?? "1");
      const asc = url.searchParams.get("direction") === "asc";
      const rows = who.repos[full]!
        .filter((i) => since === null || Date.parse(i.updated_at) >= Date.parse(since))
        .sort((a, b) => (Date.parse(a.updated_at) - Date.parse(b.updated_at)) * (asc ? 1 : -1) || a.number - b.number);
      const body = JSON.stringify(rows.slice((page - 1) * per, page * per).map((i) => issueJson(owner, repo, i)));
      const etag = etagOf(body);
      const out = new Headers({ "content-type": "application/json", etag, "x-ratelimit-remaining": "4999", "x-ratelimit-reset": "9999999999" });
      if (page * per < rows.length) {
        const next = new URL(url);
        next.searchParams.set("page", String(page + 1));
        out.set("link", `<${next.toString()}>; rel="next"`);
      }
      if (headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: out });
      return new Response(body, { status: 200, headers: out });
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
}

/** `n` issues of one repository, updated a minute apart from `start`. */
export function issues(n: number, start = Date.parse("2026-11-01T00:00:00Z"), from = 1): FakeIssue[] {
  return Array.from({ length: n }, (_, i) => ({
    number: from + i,
    title: `Issue ${from + i}`,
    updated_at: new Date(start + (from + i) * 60_000).toISOString(),
  }));
}
