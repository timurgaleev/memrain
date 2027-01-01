/**
 * Fits a `search` or `query` answer into what an agent's client shows.
 *
 * Clients do not show a tool result of any size: past about 50,000 characters
 * Claude Code hands the agent a file path and a 2 KB preview, and Codex cuts
 * the middle out past 48,000 bytes. An answer over that line is paid for and
 * not read.
 *
 * Rows leave in rank order, whole, until the size is reached. The rest is
 * named in `more`, with the complete next call. That call is the same one with
 * `cursor: "rows:<n>"`: dispatch takes the cursor out, runs the same search and
 * leaves out the first n rows, so the parts join with no gap and no repeat. An
 * offset would not do: it counts ranked chunks, and some of those are dropped
 * before the answer is written.
 */
import { OperationError } from "../core/operation-error.ts";
import { pageSlugForHit, cutAtWordBoundary } from "../core/search/snippet-cap.ts";

/** UTF-8 bytes of an answer to a call that names no size. */
export const DEFAULT_ANSWER_BYTES = 24_000;
/** The most any answer holds, whatever size the call names. */
export const MAX_ANSWER_BYTES = 45_000;
/** Room kept for `more`. */
const MORE_BYTES = 1_200;
/** Pages named in `more`. */
const NAMED_PAGES = 8;
/** The least a cut first row keeps. */
const MIN_CUT_CHARS = 400;

const FITTED_TOOLS: ReadonlySet<string> = new Set(["search", "query"]);
/** A call with one of these says how much it wants and gets the larger size. */
const SIZE_PARAMS = ["k", "token_budget", "window"] as const;
const ROWS_CURSOR = /^rows:(\d{1,4})$/;
const FRAME_END = /\n<\/(?:external_content|flagged_content)>$/;

interface Row { content?: unknown; sourcePath?: unknown; source_id?: unknown }
type Args = Record<string, unknown>;

const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

/** Takes a `rows:` cursor out of the arguments: the rest, and how many rows earlier parts showed. */
export function takeRowsCursor(tool: string, args: Args): { args: Args; skip: number } {
  if (!FITTED_TOOLS.has(tool) || args["cursor"] === undefined) return { args, skip: 0 };
  const { cursor, ...rest } = args;
  const m = typeof cursor === "string" ? ROWS_CURSOR.exec(cursor) : null;
  if (!m) {
    throw new OperationError("invalid_params", `${tool}: \`cursor\` is not one this tool gave out`,
      "Pass the arguments of `more.next` unchanged, or leave `cursor` out.");
  }
  return { args: rest, skip: Number(m[1]) };
}

function pageOf(row: Row): string | null {
  return typeof row.sourcePath === "string"
    ? pageSlugForHit(row.sourcePath, undefined, typeof row.source_id === "string" ? row.source_id : null) : null;
}

/** The first row alone is over the size: keep its start, inside its frame, and name the call that reads the page. */
function cutRow(row: Row, room: number): Row {
  if (typeof row.content !== "string") return row;
  const end = FRAME_END.exec(row.content)?.[0] ?? "";
  const text = end ? row.content.slice(0, -end.length) : row.content;
  const slug = pageOf(row);
  const marks = { truncated: true, ...(slug ? { full: `page_get ${JSON.stringify({ slug, source_id: row.source_id || "default" })}` } : {}) };
  let keep = Math.max(MIN_CUT_CHARS, Math.min(text.length, room));
  for (;;) {
    const out = { ...row, content: cutAtWordBoundary(text, keep) + end, ...marks };
    if (keep <= MIN_CUT_CHARS || bytesOf(out) <= room) return out;
    keep = Math.max(MIN_CUT_CHARS, Math.floor(keep * 0.8));
  }
}

/**
 * The answer's text with the rows that fit, after the `skip` rows an earlier
 * part showed. `whole`: no size applies (a caller inside this process), only
 * the cursor. The facts block and the notices belong to the first part.
 */
export function fitAnswer(tool: string, args: Args, text: string, skip: number, whole: boolean): string {
  if (!FITTED_TOOLS.has(tool) || (whole && skip === 0)) return text;
  const named = SIZE_PARAMS.some((p) => args[p] !== undefined);
  const max = whole ? Number.POSITIVE_INFINITY : named ? MAX_ANSWER_BYTES : DEFAULT_ANSWER_BYTES;
  if (skip === 0 && Buffer.byteLength(text, "utf8") <= max) return text;
  const payload = JSON.parse(text) as Args;
  const all = payload["hits"] as Row[] | undefined;
  if (!Array.isArray(all) || all.length === 0) return text;
  if (skip > 0) { delete payload["facts"]; delete payload["facts_truncated"]; delete payload["hint"]; }
  const left = all.slice(skip);
  const room = max - bytesOf({ ...payload, hits: [] }) - MORE_BYTES;
  const rows: Row[] = [];
  let used = 0;
  for (const row of left) {
    const cost = bytesOf(row) + 1;
    if (used + cost > room) {
      if (rows.length === 0) rows.push(cutRow(row, room));
      break;
    }
    rows.push(row);
    used += cost;
  }
  const rest = left.slice(rows.length);
  const shown = skip + rows.length;
  const here = new Set(rows.map(pageOf));
  const pages = [...new Set(rest.map(pageOf))].filter((slug): slug is string => slug !== null && !here.has(slug));
  const more = rest.length === 0
    ? { rows: rows.length === 0 ? `none left of ${all.length}` : `${skip + 1}-${shown} of ${all.length}, the last part` }
    : {
        rows: `${skip + 1}-${shown} of ${all.length}, best first; the rest did not fit in one answer`,
        ...(pages.length > 0 ? { pages: pages.slice(0, NAMED_PAGES) } : {}),
        next: { tool, arguments: { ...args, cursor: `rows:${shown}` } },
      };
  return JSON.stringify({ ...payload, hits: rows, more });
}
