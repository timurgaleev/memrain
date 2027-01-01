/**
 * Two ways to read pages that are built on `page_get`: a set of pages in one
 * answer (`page_get {slugs}`) and the `fetch` of a search + fetch pair. Every
 * page goes through the page_get handler handed in as `read`, so it passes the
 * same access checks as a call of its own, and one the caller may not read is
 * answered like one that does not exist.
 */
import { isOperationError, OperationError } from "../core/operation-error.ts";
import { PAGE_BODY_MAX_BYTES } from "../core/page-window.ts";
import { MAX_ANSWER_BYTES } from "./answer-fit.ts";

type Args = Record<string, unknown>;
/** One page_get answer as an object; throws the OperationError page_get would. */
export type ReadPage = (args: Args) => Promise<Args>;

/** Addresses one call names, a folder's pages counted one by one. */
export const MAX_SLUGS = 100;
/** Pages one answer holds, so that a call costs at most this many page reads. */
const MAX_PAGES = 20;
/** Of a page too long for one answer, the first part: this much, or half of it until it fits. */
const LONG_PAGE_BYTES = 30_000;
const LEAST_PAGE_BYTES = 1_000;
/** What may be asked of every page of a set; the rest names one page's history or one part of its body. */
const SET_PARAMS: ReadonlySet<string> = new Set(["slugs", "source_id", "section", "lines", "grep", "context", "include_deleted", "include_quarantined"]);

const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

function invalid(message: string, suggestion: string): OperationError {
  return new OperationError("invalid_params", `page_get: ${message}`, suggestion);
}

/** The pages of `page_get {slugs}`. `folder` lists the addresses under a prefix, at most `limit`. */
export async function readPages(read: ReadPage, folder: (prefix: string, limit: number) => Promise<string[]>, args: Args): Promise<Args> {
  const asked = args["slugs"];
  if (args["slug"] !== undefined) throw invalid("pass `slug` or `slugs`, not both", "Put every address into slugs.");
  if (!Array.isArray(asked) || asked.length === 0 || asked.length > MAX_SLUGS || asked.some((s) => typeof s !== "string" || s.trim() === "" || s === "*" || s === "/*")) {
    throw invalid(`\`slugs\` must be 1 to ${MAX_SLUGS} page addresses`, 'Pass e.g. ["people/alice", "projects/x/*"]; a * is read only after a folder, at the end.');
  }
  const other = Object.keys(args).find((k) => args[k] !== undefined && !SET_PARAMS.has(k));
  if (other !== undefined) throw invalid(`\`${other}\` goes with one page`, "Read that page with slug.");

  const slugs: string[] = [];
  let cut = false;
  for (const entry of asked as string[]) {
    const found = entry.endsWith("/*") ? await folder(entry.slice(0, -1), MAX_SLUGS + 1) : [entry.trim()];
    for (const slug of found) {
      if (slugs.includes(slug)) continue;
      if (slugs.length === MAX_SLUGS) { cut = true; break; }
      slugs.push(slug);
    }
  }

  const { slugs: _slugs, ...each } = args;
  const answer = (pages: unknown[], rest: string[]): Args => ({
    ok: true,
    pages,
    ...(rest.length > 0 ? { more: { pages: rest.length, next: { tool: "page_get", arguments: { ...each, slugs: rest } } } } : {}),
    ...(cut ? { notice: `Only the first ${MAX_SLUGS} addresses were taken. List the others with page_list and slug_prefix.` } : {}),
  });
  const pages: unknown[] = [];
  for (const [i, slug] of slugs.entries()) {
    if (pages.length === MAX_PAGES) return answer(pages, slugs.slice(i));
    let page: Args;
    try {
      const { ok: _ok, ...one } = await read({ ...each, slug });
      page = one;
    } catch (e) {
      if (!isOperationError(e)) throw e;
      // Without the message: the codes and the static advice are the same for a closed page and a missing one.
      const { error, next_step, suggestion } = e.toEnvelope(true);
      page = { slug, error, next_step, ...(suggestion !== undefined ? { suggestion } : {}) };
    }
    const fits = (): boolean => bytesOf(answer([...pages, page], slugs.slice(i + 1))) <= MAX_ANSWER_BYTES;
    if (!fits()) {
      if (pages.length > 0) return answer(pages, slugs.slice(i));
      // The first page alone is too long: its first part, unless the call asked for lines or a section of it.
      if (["section", "lines", "grep"].every((k) => each[k] === undefined)) {
        for (let size = LONG_PAGE_BYTES; size >= LEAST_PAGE_BYTES && !fits(); size = Math.floor(size / 2)) {
          const { ok: _ok, ...part } = await read({ ...each, slug, max_bytes: size });
          page = part;
        }
      }
      if (!fits()) {
        page = { slug, error: "result_too_large", next_step: "fix_call", suggestion: "Read this page in a call of its own: page_get with slug, and fewer lines or offset with max_bytes." };
      }
    }
    pages.push(page);
  }
  return answer(pages, []);
}

/** A page id of `fetch`: the address, and after `#` the byte a long page is read on from. No address holds a `#`. */
const FETCH_ID = /^([^#]{1,1000})(?:#(\d{1,12}))?$/;

/** `fetch {id}`: one page as { id, title, text, url, metadata }, the shape an app built for a search + fetch pair reads. */
export async function fetchPage(read: ReadPage, args: Args): Promise<Args> {
  const id = typeof args["id"] === "string" ? args["id"].trim() : "";
  const parts = FETCH_ID.exec(id);
  if (!parts) throw new OperationError("invalid_params", "fetch: `id` is not one a search returned", "Pass the slug of a search hit, or metadata.next_id of the last part.");
  const slug = parts[1]!;
  const got = await read({ slug, max_bytes: PAGE_BODY_MAX_BYTES, ...(parts[2] !== undefined ? { offset: Number(parts[2]) } : {}) });
  const page = got["page"] as Args;
  const next = got["next_offset"];
  return {
    id,
    title: typeof page["title"] === "string" && page["title"] !== "" ? page["title"] : slug,
    text: typeof page["body_window"] === "string" ? page["body_window"] : "",
    url: `page://${slug}`,
    metadata: {
      slug: page["slug"], source_id: page["source_id"], type: page["type"], updated_at: page["updated_at"], version: got["version"],
      ...(typeof next === "number" ? { next_id: `${slug}#${next}`, total_bytes: got["total_bytes"] } : {}),
      ...(got["notice"] === "page_quarantined" ? { notice: "page_quarantined" } : {}),
    },
  };
}
