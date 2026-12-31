// A long page comes in parts (page_get with `max_bytes`, http/admin-tool.ts). Free of DOM and React so the root test
// runner can load it.
import { endsInFrontMatter, pageBlocks, visibleText } from "./markdown.ts";
import { locateQuote } from "./quote-find.ts";
import { ToolError } from "./tool-result.ts";

/** The most the server puts in one part. */
export const PART_BYTES = 131_072;

/** The start of a page's text, as far as it was read. Sizes are bytes; `next` is null at the end. */
export interface PageText { text: string; next: number | null; total: number; hash: string }

/** Reads on from `from` until `enough` or the end. `step` is told of every part, so a failure later loses none of them. */
export async function readOn(
  from: PageText,
  ask: (part: { offset: number; expect_hash: string }) => Promise<PageText>,
  enough: (now: PageText) => boolean,
  step: (now: PageText) => void = () => {},
): Promise<PageText> {
  let at = from;
  while (at.next !== null) {
    const part = await ask({ offset: at.next, expect_hash: at.hash });
    // The server compares the hash; a text it stopped showing keeps its hash and comes back empty.
    if (part.hash !== at.hash || part.total !== at.total) throw new ToolError("page_changed", "This page was changed while you were reading it.", 409);
    at = { ...at, text: at.text + part.text, next: part.next };
    step(at);
    if (enough(at)) break;
  }
  return at;
}

/**
 * For readOn: asks `enough` each time the text grew by half since it was last asked, and where the reading ends (the
 * end of the page, or `stop` bytes). Asked after every part, a search of the whole text would run dozens of times.
 */
export function asItGrows(from: number, stop: number, enough: (now: PageText) => boolean): (now: PageText) => boolean {
  let asked = from;
  return (now) => {
    const last = now.next === null || now.next > stop;
    if (!last && now.next! < asked * 1.5) return false;
    asked = now.next ?? now.total;
    return enough(now) || last;
  };
}

const LINE_MAX = 2_000;

/**
 * The text to format: the line a part ends in waits for its rest, so half a link or half a table row never shows. So
 * does a hidden block on top of the page: until its end is read it would pass for text.
 */
export function wholeLines({ text, next }: Pick<PageText, "text" | "next">): string {
  if (next === null) return text;
  const end = text.lastIndexOf("\n") + 1;
  const whole = end > 0 && text.length - end <= LINE_MAX ? text.slice(0, end) : text;
  return endsInFrontMatter(whole) ? "" : whole;
}

/** A stretch of the text a page shows, in characters from its start. */
export interface Passage { start: number; end: number }

/** Where the page shows the quote, or null. Read from the start each time: a fence or a table opened long before decides what is seen. */
export function findPassage(source: string, title: string, quote: string): Passage | null {
  const { texts, starts } = visibleText(pageBlocks(source, title, Infinity).blocks);
  const span = locateQuote(texts, quote, starts);
  if (span === null) return null;
  const before = (node: number) => texts.slice(0, node).reduce((n, t) => n + t.length, 0);
  return { start: before(span.start[0]) + span.start[1], end: before(span.end[0]) + span.end[1] };
}

const HIT_QUOTE_MAX = 120;

/**
 * A short piece of a search hit, as the page shows it, for the link that opens the page there: from the paragraph with
 * a searched word, else from the longest one. "" when there is nothing to quote.
 */
export function hitQuote(content: string, title: string, query: string): string {
  const { texts, starts } = visibleText(pageBlocks(content, title, Infinity).blocks);
  const parts = starts.map((s, i) => texts.slice(s, starts[i + 1]).join("").replace(/\s+/g, " ").trim());
  const words = query.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
  const firstWord = (part: string): number => Math.min(...words.map((w) => part.toLowerCase().indexOf(w)).filter((n) => n >= 0), Infinity);
  const part = parts.find((x) => firstWord(x) < Infinity) ?? parts.reduce((a, b) => (b.length > a.length ? b : a), "");
  // From the word on, or from the start when the word is near it.
  const at = firstWord(part);
  const from = at < Infinity && at > HIT_QUOTE_MAX / 2 ? part.lastIndexOf(" ", at) + 1 : 0;
  const cut = part.slice(from, from + HIT_QUOTE_MAX);
  return from + HIT_QUOTE_MAX < part.length && cut.includes(" ") ? cut.slice(0, cut.lastIndexOf(" ")) : cut;
}

/** How much of the page is shown, in whole percent, and never 0 or 100 while a part is missing. */
export const shownPercent = (next: number, total: number): number => Math.min(99, Math.max(1, Math.floor((next / total) * 100)));
