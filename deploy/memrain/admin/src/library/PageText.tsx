import React, { useEffect, useMemo, useRef, useState } from "react";
import { tool } from "../api.ts";
import { describeError } from "../hooks.ts";
import { Markdown } from "../components/Markdown.tsx";
import { fmtSize } from "../lib/format.ts";
import { asItGrows, findPassage, PART_BYTES, readOn, shownPercent, wholeLines } from "../lib/page-parts.ts";
import type { PageText, Passage } from "../lib/page-parts.ts";
import { parsePageGet, ToolError } from "../lib/tool-result.ts";

/** Above this the browser would work for seconds on the whole text, so it is only read on part by part. */
const SHOW_ALL_MAX = 4 * 1024 * 1024;

/** Which text: a page as it is now, or one of its earlier versions. */
export interface TextOf { slug: string; version?: number }

/** A page of ordinary size comes whole; a long one starts with its first part. */
export const openPage = async (of: TextOf, signal: AbortSignal, part: Record<string, unknown> = {}) =>
  parsePageGet(await tool("page_get", { ...of, max_bytes: PART_BYTES, ...part }, signal));

const QUOTE_HIGHLIGHT = "cite-quote";

/** The passage as a Range over the text nodes of the rendered page. */
function rangeOf(root: HTMLElement, { start, end }: Passage): Range | null {
  const range = document.createRange();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let from = 0;
  let open = false;
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    const to = from + n.length;
    if (!open && start < to) {
      range.setStart(n, start - from);
      open = true;
    }
    if (open && end <= to) {
      range.setEnd(n, end - from);
      return range;
    }
    from = to;
  }
  return null;
}

/** Brings the passage itself to the middle: its paragraph can be many screens long, and a line of code many wide. */
function scrollToRange(range: Range): void {
  const first = () => range.getClientRects()[0] ?? range.getBoundingClientRect();
  const wide = range.startContainer.parentElement?.closest(".md-code, .table-wrap");
  if (wide) wide.scrollLeft += first().left - wide.getBoundingClientRect().left - wide.clientWidth / 2;
  window.scrollBy(0, first().top - window.innerHeight / 2);
}

/**
 * Marks the passage in the rendered body with the CSS Custom Highlight API, which paints a Range without touching the
 * DOM React owns, and scrolls it into view. A browser without the API shows the page unmarked. A text that only grew at
 * its end keeps the reader's place.
 */
function useHighlight(body: React.RefObject<HTMLElement | null>, passage: Passage | null, rendered: string | null): void {
  const marked = useRef<string | null>(null);
  useEffect(() => {
    if (rendered === null) marked.current = null;
    if (!passage || rendered === null || !body.current || typeof Highlight === "undefined" || !CSS.highlights) return;
    const range = rangeOf(body.current, passage);
    if (!range) return;
    CSS.highlights.set(QUOTE_HIGHLIGHT, new Highlight(range));
    if (marked.current === null || !rendered.startsWith(marked.current)) scrollToRange(range);
    marked.current = rendered;
    return () => { CSS.highlights.delete(QUOTE_HIGHLIGHT); };
  }, [body, passage, rendered]);
}

type Loading = "more" | "all" | "quote";

/**
 * A page's text. One that came in parts says how much of it is shown and reads on when asked; with a `quote` it reads
 * on by itself up to the quoted passage. `onReload` opens the page anew once its text changed under the reader.
 */
export function PageTextView({ of, first, title, quote = null, raw = false, onReload }: {
  of: TextOf; first: PageText; title: string; quote?: string | null; raw?: boolean; onReload: () => void;
}) {
  const [at, setAt] = useState(first);
  const shown = useMemo(() => wholeLines(at), [at]);
  // The one answer to where the quote is: it ends the search, writes the status and places the highlight. The search
  // while reading on leaves its last answer here, as finding it again in megabytes takes a while.
  const looked = useRef<{ text: string; quote: string; passage: Passage | null } | null>(null);
  const look = (text: string, wanted: string): Passage | null => {
    if (looked.current?.text !== text || looked.current.quote !== wanted) looked.current = { text, quote: wanted, passage: findPassage(text, title, wanted) };
    return looked.current.passage;
  };
  const passage = useMemo(() => (quote ? look(shown, quote) : null), [shown, title, quote]);
  const [loading, setLoading] = useState<{ what: Loading; next: number } | null>(
    () => (quote && at.next !== null && passage === null ? { what: "quote", next: at.next } : null));
  const [failed, setFailed] = useState<{ error: unknown; what: Loading } | null>(null);
  const asking = useRef<AbortController | null>(null);
  const notice = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const pressed = useRef<{ button: HTMLElement; atTop: boolean; blocks: number; chars: number } | null>(null);
  useHighlight(body, passage, raw ? null : shown);

  const load = async (what: Loading) => {
    const mine = asking.current = new AbortController();
    setFailed(null);
    setLoading({ what, next: at.next ?? at.total });
    let got = at;
    try {
      await readOn(at, async (part) => {
        const r = await openPage(of, mine.signal, part);
        if (r.kind !== "page") throw new ToolError("not_found", "This page is no longer here.", 404);
        return r.text;
      }, what === "quote" ? asItGrows(at.next ?? at.total, SHOW_ALL_MAX, (now) => look(wholeLines(now), quote ?? "") !== null) : () => what === "more",
      (now) => {
        got = now;
        if (!mine.signal.aborted) setLoading({ what, next: now.next ?? now.total });
      });
    } catch (e) {
      if (!mine.signal.aborted) setFailed({ error: e, what });
    }
    if (mine.signal.aborted) return;
    setAt(got);
    setLoading(null);
  };
  useEffect(() => {
    if (loading) void load(loading.what);
    return () => asking.current?.abort();
  }, []);

  // A button that is busy keeps the focus, so it is never `disabled`; a second press does nothing.
  const press = (what: Loading) => (e: React.MouseEvent<HTMLButtonElement>) => {
    if (loading) return;
    const md = body.current?.querySelector(".md");
    pressed.current = { button: e.currentTarget, atTop: notice.current?.contains(e.currentTarget) ?? false, blocks: md?.childElementCount ?? 0, chars: md?.textContent.length ?? 0 };
    void load(what);
  };
  // The button goes once all is shown. The focus then goes to where it stood: the notice, or the first new text.
  useEffect(() => {
    const was = pressed.current;
    if (!was || loading) return;
    pressed.current = null;
    if (was.button.isConnected || document.activeElement !== document.body) return;
    const md = body.current?.querySelector<HTMLElement>(".md");
    const grew = md ? rangeOf(md, { start: was.chars, end: was.chars + 1 }) : null;
    const block = md && grew ? [...md.children].findIndex((b) => b.contains(grew.startContainer)) : -1;
    let next: HTMLElement | null = was.atTop ? notice.current : body.current;
    if (!was.atTop && block >= was.blocks) next = md!.children[block] as HTMLElement;
    else if (!was.atTop && grew) {
      // The block was there before and only grew: a mark inside it holds the place. Nothing renders this text again,
      // since all of it is shown now.
      next = document.createElement("span");
      grew.insertNode(next);
    }
    if (!next) return;
    next.tabIndex = -1;
    next.focus({ preventScroll: true });
  }, [loading]);

  const text = <div ref={body}>{raw ? <pre className="raw">{at.text}</pre> : shown === "" && at.next !== null
    ? <p className="empty-note">The text of this page starts further on. “As written” shows what stands before it.</p>
    : <Markdown source={shown} title={title} whole />}</div>;
  if (first.next === null) return text;

  const changed = failed?.error instanceof ToolError && failed.error.code === "page_changed";
  const share = at.next === null ? 100 : shownPercent(at.next, at.total);
  const missed = quote && passage === null && !loading && failed?.what !== "quote";
  const problem = failed === null ? null : changed ? "This page was changed while you were reading it. Reload it to read the new text."
    : `The rest could not be loaded. ${describeError(failed.error)}`;
  const reload = <button type="button" className="btn btn-secondary btn-sm" onClick={onReload}>Reload the page</button>;
  // The top and the end of the text can be many screens apart: each says what went wrong and offers what to do.
  return (
    <>
      <div className="notice notice-action" ref={notice}>
        <span role="status">
          {loading?.what === "quote" ? "Looking for the quoted passage in this long page…"
            : changed ? problem
              : at.next === null ? `This is a long page (${fmtSize(at.total)}). All of it is shown.`
                : `This is a long page (${fmtSize(at.total)}). The first ${share}% is shown. Find and copy in your browser reach only that part.${problem ? ` ${problem}` : ""}`}
          {missed && ` The quoted passage was not found${at.next === null ? "" : " in this part"}. The page may have changed since it was quoted.`}
        </span>
        {changed ? reload : at.next !== null && at.total <= SHOW_ALL_MAX && (
          <button type="button" className="btn btn-secondary btn-sm" aria-disabled={loading !== null || undefined} onClick={press("all")}>
            {loading !== null && loading.what !== "more" ? `Loading… ${shownPercent(loading.next, at.total)}%` : "Show all"}
          </button>
        )}
      </div>
      {text}
      {problem !== null && <p className="error-text mt-2" role="alert">{problem}</p>}
      {at.next !== null && (
        <p className="mt-3">
          {changed ? reload : (
            <button type="button" className="btn btn-secondary btn-sm" aria-disabled={loading !== null || undefined} onClick={press(failed?.what ?? "more")}>
              {loading?.what === "more" ? "Loading…" : failed !== null ? "Try again" : "Show more"}
            </button>
          )}
          <span className="muted small"> {share}% shown</span>
        </p>
      )}
    </>
  );
}
