/**
 * What people wrote under a GitHub issue or pull request: its comments and,
 * for a pull request, its reviews and the comments on its lines
 * (GET /repos/{o}/{r}/issues/{n}/comments, .../pulls/{n}/reviews and
 * .../pulls/{n}/comments, 100 to a page, oldest first).
 *
 * Asked only for an item about to be written, so an item stored at its version
 * costs nothing. The issue list says how many comments an item has, and one
 * without any is not asked; it does not count reviews, so a pull request takes
 * two requests more.
 *
 * A list the token may not read (403, 404, 410) or one larger than the client
 * reads, refused on its first page, is named in `unread`, and the item is
 * stored with the rest. Any other failure is the caller's: the item is not
 * written without its comments, or nothing would ever read them. So is a list
 * that broke off after a page, or one that is refused now while the stored page
 * holds entries of it (`kept`): part of a list never takes the place of the
 * whole one. That failure is the item's alone (`own`).
 */
import type { Engine } from "../engine/interface.ts";
import type { ConnectorClient, ConnectorResponse } from "./client.ts";
import { ConnectorRequestError } from "./client.ts";
import type { GithubItem, GithubRemark, GithubTalk } from "./github-render.ts";

const PER_PAGE = 100;
/** Pages read of one list: with three lists an item takes at most 30 requests, a tenth of a run's share. */
const MAX_PAGES = 10;
const MAX_BYTES = 32 * 1024 * 1024;

/** `requests`: how many it took, the client's own retries aside. */
export type GithubTalkResult = { requests: number } & ({ ok: true; talk: GithubTalk } | { ok: false; response: ConnectorResponse; own: boolean });

/** What the brain holds of an item. */
export interface StoredItem {
  version: string | null;
  /** Its comments were read; a page an earlier release wrote says nothing about them. */
  talk: boolean;
  /** How many comments GitHub counted when they were read; null on a page without them. */
  counted: number | null;
  /** The lists its page holds entries of. */
  kept: ReadonlySet<string>;
}

/** The stored pages of these items, by slug. */
export async function storedItems(engine: Engine, sourceId: string, slugs: readonly string[]): Promise<Map<string, StoredItem>> {
  if (slugs.length === 0) return new Map();
  const r = await engine.query<{ slug: string; version: string | null; talk: boolean; counted: string | null; lists: string | null }>(
    // scope: operator-only the one source this run writes, by its items' own slugs
    `SELECT slug, compiled_truth->>'updated_at' AS version, compiled_truth->'comments' IS NOT NULL AS talk,
            compiled_truth->>'comments_counted' AS counted, compiled_truth->>'comment_lists' AS lists
       FROM pages WHERE slug = ANY($1::text[]) AND source_id = $2 AND deleted_at IS NULL`,
    [[...slugs], sourceId],
  );
  return new Map(r.rows.map((row) => [row.slug, {
    version: row.version, talk: row.talk, counted: row.counted === null ? null : Number(row.counted),
    kept: new Set(row.lists === null ? [] : JSON.parse(row.lists) as string[]),
  }]));
}

/** GitHub counts another number of comments than when this page's were read: some were added or deleted, whatever the item's time says. */
export const countMoved = (stored: StoredItem | undefined, item: GithubItem): boolean =>
  stored !== undefined && stored.counted !== null && stored.counted !== item.comments;

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

function remark(raw: unknown, review: boolean): GithubRemark | null {
  if (raw === null || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const body = str(o["body"])?.trim() ?? "";
  const state = review ? str(o["state"])?.toLowerCase().replaceAll("_", " ") ?? null : null;
  // A review not sent yet is shown to its writer alone. One that only holds line comments says nothing itself.
  if (state === "pending" || (body === "" && (!review || state === "commented"))) return null;
  const path = str(o["path"]);
  const line = typeof o["line"] === "number" ? `:${o["line"]}` : "";
  return {
    author: str((o["user"] as Record<string, unknown> | null | undefined)?.["login"]),
    at: str(o[review ? "submitted_at" : "created_at"]),
    about: path === null ? state : `${path}${line}`,
    body,
  };
}

export async function readGithubTalk(client: ConnectorClient, owner: string, repo: string, item: GithubItem, kept?: ReadonlySet<string>): Promise<GithubTalkResult> {
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const talk: GithubTalk = { comments: [], reviews: [], lineComments: [], unread: [], cut: [] };
  const lists = [
    ...(item.comments > 0 ? [{ into: talk.comments, name: "comments", path: `${base}/issues/${item.number}/comments` }] : []),
    ...(item.is_pull_request ? [
      { into: talk.reviews, name: "reviews", path: `${base}/pulls/${item.number}/reviews` },
      { into: talk.lineComments, name: "review comments", path: `${base}/pulls/${item.number}/comments` },
    ] : []),
  ];
  let requests = 0;
  const challenge = (status: number, error: string): ConnectorResponse => ({ class: "challenge", status, body: null, next: null, error });
  for (const { into, name, path } of lists) {
    let next: string | null = `${path}?per_page=${PER_PAGE}`;
    for (let page = 0; next !== null; page++) {
      if (page >= MAX_PAGES) {
        talk.cut.push(name);
        break;
      }
      requests++;
      let res: ConnectorResponse;
      try {
        res = await client.get(next, { maxBytes: MAX_BYTES });
      } catch (e) {
        if (!(e instanceof ConnectorRequestError)) throw e;
        return { ok: false, response: challenge(0, e.message), own: false, requests };
      }
      if (res.class === "forbidden" || res.status === 410 || res.tooLarge === true) {
        if (page > 0 || kept?.has(name) === true) {
          return { ok: false, response: challenge(res.status, `GitHub did not give the ${name} to their end (HTTP ${res.status}); what was stored before stays`), own: true, requests };
        }
        talk.unread.push(name);
        break;
      }
      if (res.class !== "ok") return { ok: false, response: res, own: false, requests };
      if (!Array.isArray(res.body)) return { ok: false, response: challenge(res.status, `the ${name} of an item are not an array`), own: false, requests };
      for (const raw of res.body as unknown[]) {
        const r = remark(raw, name === "reviews");
        if (r !== null) into.push(r);
      }
      next = res.next;
    }
  }
  return { ok: true, talk, requests };
}
