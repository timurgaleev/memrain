/**
 * `page_put_many`: several page_put calls in one. Each page goes through the
 * whole page_put path handed in as `put`, so its access, version check and
 * receipt are those of a call of its own, and one refused page does not stop
 * the others.
 */
import { createHash } from "node:crypto";
import { OperationError } from "../core/operation-error.ts";
import type { ToolCallResult } from "./dispatch.ts";

type Args = Record<string, unknown>;

export const MAX_BATCH_PAGES = 50;
/** No new page is begun after this, so that the answer comes before an app gives up waiting. */
const START_MS = 25_000;
/** Leaves room in a page's own receipt id (MAX_REQUEST_ID_LEN). */
const MAX_BATCH_ID_LEN = 90;

function invalid(message: string, suggestion: string): OperationError {
  return new OperationError("invalid_params", `page_put_many: ${message}`, suggestion);
}

/** A tool's answer as an object; an unexpected failure is answered in plain words, which cannot say whether the page was written. */
function bodyOf({ content }: ToolCallResult): Args {
  const text = content[0]!.text;
  try { return JSON.parse(text) as Args; } catch {
    return { error: "failed", message: text, next_step: "read_again", suggestion: "Read the page with page_get first; send it again only if your text is not there." };
  }
}

export async function putPages(put: (page: Args) => Promise<ToolCallResult>, args: Args): Promise<{ isError: boolean; body: Args }> {
  const pages = args["pages"] as unknown[];
  if (pages.length === 0 || pages.length > MAX_BATCH_PAGES) throw invalid(`\`pages\` takes 1 to ${MAX_BATCH_PAGES} pages`, "Split the rest into another call.");
  const slugs = pages.map((p) => (p !== null && typeof p === "object" && !Array.isArray(p) ? (p as Args)["slug"] : undefined));
  if (slugs.some((s) => typeof s !== "string" || s === "")) throw invalid("every page needs a `slug`", "Pass each page as page_put takes it: {slug, markdown_body, …}.");
  if (new Set(slugs).size < slugs.length) throw invalid("a page is listed twice", "List every slug once.");
  const batch = args["request_id"];
  if (batch !== undefined && (typeof batch !== "string" || batch.trim() === "" || batch.length > MAX_BATCH_ID_LEN)) {
    throw invalid(`\`request_id\` must be 1 to ${MAX_BATCH_ID_LEN} characters`, "Pass a short id of your own, such as a UUID.");
  }

  const startedAt = Date.now();
  const done: Args[] = [];
  for (const [i, page] of (pages as Args[]).entries()) {
    if (i > 0 && Date.now() - startedAt > START_MS) break;
    // By address, not by place, so that the same id also fits a call with only the rest of the pages.
    const receipt = batch === undefined ? {} : { request_id: `${batch}:${createHash("sha256").update(page["slug"] as string).digest("hex").slice(0, 32)}` };
    const answer = await put({ ...page, ...receipt });
    done.push({ ...bodyOf(answer), slug: page["slug"], ok: answer.isError !== true });
  }
  const failed = done.filter((p) => p["ok"] === false);
  const saved = done.length - failed.length;
  const body = {
    ok: saved > 0, saved, failed: failed.length, pages: done,
    ...(done.length < pages.length ? { not_started: slugs.slice(done.length), notice: "Time ran out. Send the pages in not_started again." } : {}),
  };
  if (saved > 0) return { isError: false, body };
  const { slug: _slug, ok: _ok, message: _message, ...first } = failed[0]!;
  return { isError: true, body: { ...first, ...body, message: `none of the ${done.length} pages was saved` } };
}
