/**
 * What the sender wrote in a mail: its text without the text its reader never
 * sees (shown-html.ts) and without the mail a reply quotes. The sender's own
 * lines under or between the quoted ones are kept.
 *
 * A reply header ("On ... wrote:", "Am ... schrieb ...:", "... пишет:") ends
 * the message only when it reads as a mail client's, or when a quote follows
 * it. A forward above any header keeps the whole text: what somebody forwards
 * is new, a quote repeats a mail of the thread.
 */
import { FORWARD_MARKER } from "../loops/detect.ts";
import { dropBlocks, tagsToText, tidyLines } from "./html-text.ts";
import { shownHtml, styleRules } from "./shown-html.ts";

/** One text part of a message, in reading order. */
export interface BodyPiece { text: string; isHtml: boolean }

/** Quoted lines start with this mark while a body is read, and a quoted picture leaves one of its own. All are noncharacters, dropped from what a sender wrote first. */
const QUOTED = "\uFDD0";
const QUOTE_END = "\uFDD1";
const PICTURE = "\uFDD2";
const withoutQuoteMarks = (text: string): string => text.replace(/[\0\uFDD0-\uFDD2]/g, "");
const isQuoted = (line: string): boolean => line.startsWith(QUOTED);
const plainQuote = (line: string): boolean => withoutQuoteMarks(line).trimStart().startsWith(">");

/** The line a mail client puts above a quote, in English, German and Russian. Tried on one short line, or on two a client wrapped. */
const REPLY_HEADERS = [
  /^On .{4,200} wrote:$/,
  /^Am .{4,200}? schrieb(?: .{1,200})?:$/,
  /^.{4,200} (?:написал(?:\(а\)|а)?|писал(?:\(а\)|а)?|пишет):$/,
  // Gmail, Yandex and Mail.ru put no verb there: "вт, 22 дек. 2026 г. в 10:00, Ana <ana@example.net>:".
  /^(?:\p{L}{2,11}\.?, )?\d{1,2}(?:\.\d{1,2}\.\d{2,4}|\s\p{L}{3,9}\.?\s\d{4})(?:\sг\.)?,?\s(?:в\s)?\d{1,2}:\d{2}.{0,200}\S@\S.{0,100}:$/u,
];
/** How a header starts that names its date first. */
const DATE_FIRST = /^(?:\p{L}{2,11}\.?, )?\d{1,2}(?:\.\d{1,2}|\s\p{L}{3,9})/u;
/** A wrapped header's first line that is a date and nothing else. */
const DATE_ONLY = /^(?:\p{L}{2,11}\.?, )?\d{1,2}(?:\.\d{1,2}(?:\.\d{2,4})?|\s(?:янв|фев|мар|апр|ма[йя]|июн|июл|авг|сен|окт|ноя|дек)\p{L}*\.?(?:\s\d{4})?)(?:\sг\.?)?,?(?:\sв)?(?:\s\d{1,2}:\d{2},?)?$/iu;
/** How the rest of a wrapped header goes on with its date. */
const DATE_GOES_ON = /^(?:\d{4}(?![\d-])|\d{1,2}:\d|г\.|в\s)/;
const isReplyHeader = (line: string): boolean => line.length <= 400 && line.endsWith(":") && REPLY_HEADERS.some((re) => re.test(line));
/** A mail client's reply header has at least two of a date, a time, an address and a client's date format; "On page 3 the auditor wrote:" has none. */
const HEADER_PARTS = [
  /\b(?:19|20)\d{2}\b|\d[/.-]\d{1,2}[/.-]\d|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{1,2}\b/,
  /\d:\d{2}/, /\S@\S/,
  // "On Mon, Dec 21, 2026, Alice wrote:", as a client writes a date with no time.
  /^On (?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (?:[A-Z][a-z]{2} \d{1,2}|\d{1,2} [A-Z][a-z]{2}),? \d{4}\b(?!.* I wrote:$)/,
];
const namesSender = (line: string): boolean => HEADER_PARTS.filter((part) => part.test(line)).length >= 2;
const ORIGINAL_MESSAGE = /^-{2,}\s*(?:Original Message|Urspr(?:ü|ue)ngliche Nachricht|Исходное сообщение|Оригинальное сообщение)\s*-{2,}$/i;
/** RFC 3676: the line a mail client puts above a signature. HTML loses its trailing space. */
const SIGNATURE_LINE = /^-- ?$/;
/** A mail client's own footer line, only ever cut at the end of a message. */
const CLIENT_FOOTER = /^(?:Sent from my [\w .'-]{1,40}|Sent from (?:Mail|Outlook|Yahoo Mail|Gmail)(?: for [\w .-]{1,30})?|Get Outlook for (?:iOS|Android|Mac|Windows))$/i;
/** A line that only says who is quoted below it. */
const WROTE_LINE = /(?:wrote|schrieb|написал(?:\(а\)|а)?|писал(?:\(а\)|а)?|пишет):\s*$/i;

/** The quote blocks Gmail, Apple Mail, Thunderbird and Proton write. An indented paragraph is a blockquote too, and is the sender's. */
const QUOTE_BLOCK_ATTRS = /gmail_quote|\btype\s*=\s*["']?cite|\bcite\s*=/i;
/** The bar other clients draw beside a quote, however its CSS is spaced. */
const quoteBar = (attrs: string): string | undefined =>
  /border(?:-left)?\s*:(?!\s*(?:none|0))([^;"'>]+)/i.exec(attrs)?.[1]!.replace(/\s+/g, "").toLowerCase();
/** Whether `text` ends with a reply header and nothing readable after it. */
function endsWithHeader(text: string): boolean {
  // At most 400 characters (markQuoteBlocks).
  // eslint-disable-next-line regexp/no-super-linear-move
  const end = text.replace(/(?:&#?\w{1,8};|[^\p{L}\p{N}:])+$/u, "");
  if (!end.endsWith(":")) return false;
  // Where a header can begin: each word of the last stretch is tried.
  const words = end.slice(-300).split(" ");
  return words.some((_, i) => {
    const line = words.slice(i).join(" ");
    return isReplyHeader(line) && namesSender(line);
  });
}

/** ">50%" or ">$5m": a figure of the sender's own, or a quote whose client puts no space after '>'. ">1. Is it signed?" is a numbered quote. */
const FIGURE = /^\s*>(?!\d{1,3}[.)]\s+\S)(?:\.?\d|[$€£=])/;
/** A quoted line of a client that puts no space after '>'. */
const COMPACT_QUOTE = /^\uFDD0?\s*>(?=[^\s>\d])/;

/** Marks '>' lines. A figure stays the sender's, unless ">text" stands above it in its run of '>' lines. */
function markPlainQuotes(text: string): string {
  let compact = false;
  return text.split("\n").map((line) => {
    if (!line.trimStart().startsWith(">")) { compact = false; return line; }
    if (FIGURE.test(line)) return compact ? QUOTED + line : line;
    compact ||= COMPACT_QUOTE.test(line);
    return QUOTED + line;
  }).join("\n");
}

/**
 * Puts the marks around each outermost quote block: one a mail client labels,
 * or one with a bar right under a reply header, and any with the bar of one of those.
 * The pieces of a message share their blocks, and the header above one, since
 * an attachment splits them. A block that never closes stays unmarked, so it
 * cannot claim the text after it.
 */
function markQuoteBlocks(texts: string[], isHtml: (piece: number) => boolean): string[] {
  const pieces = texts.map((text, piece) => isHtml(piece) ? text : "");
  const tags = pieces.flatMap((html, piece) => [...html.slice(0, html.lastIndexOf(">") + 1).matchAll(/<(\/?)blockquote([^>]*)>/gi)].map((tag) => ({ piece, tag })));
  const open: number[] = [];
  const closedBy = new Map<number, number>();
  tags.forEach(({ tag }, i) => {
    if (!tag[1]) { open.push(i); return; }
    const opener = open.pop();
    if (opener !== undefined) closedBy.set(opener, i);
  });
  // The end of the text above a block, read forward once.
  let above = "";
  let readTo = { piece: 0, at: 0 };
  const underHeader = (piece: number, at: number): boolean => {
    for (let i = readTo.piece; i <= piece; i++) {
      const part = texts[i]!.slice(i === readTo.piece ? readTo.at : 0, i === piece ? at : undefined);
      above = `${above} ${isHtml(i) ? tagsToText(part) : part}`.replace(/\s+/g, " ").slice(-400);
    }
    readTo = { piece, at };
    return endsWithHeader(above);
  };
  const out = pieces.map(() => "");
  const from = pieces.map(() => 0);
  let until = -1;
  const bars = new Set<string>();
  tags.forEach(({ piece, tag }, i) => {
    const html = pieces[piece]!;
    const isEnd = i === until;
    if (!isEnd) {
      if (i < until || !closedBy.has(i)) return;
      const bar = quoteBar(tag[2]!);
      const isQuote = QUOTE_BLOCK_ATTRS.test(tag[2]!) || (bar !== undefined && (bars.has(bar) || underHeader(piece, tag.index)));
      if (!isQuote) return;
      if (bar !== undefined) bars.add(bar);
    }
    const at = isEnd ? tag.index + tag[0].length : tag.index;
    out[piece] += html.slice(from[piece], at) + (isEnd ? QUOTE_END : QUOTED);
    from[piece] = at;
    if (!isEnd) until = closedBy.get(i)!;
  });
  return pieces.map((html, piece) => out[piece] + html.slice(from[piece]));
}

/** Splits a line where a quote block opens after text. */
function quoteBlocksOnOwnLine(line: string): string[] {
  const out: string[] = [];
  for (const part of line.split(/(?=\uFDD0)/)) {
    if (out.length > 0 && !/[^\s\uFDD0\uFDD1]/.test(out.at(-1)!)) out.push(out.pop()! + part);
    else out.push(part);
  }
  return out;
}

/** One HTML piece as text whose quoted lines are marked: those that start inside a quote block, and one that opens a block with no text. */
function htmlPieceToLines(html: string, block: { open: boolean }): string {
  const read = (marks: string) => { for (const c of marks) block.open = c === QUOTED ? true : c === QUOTE_END ? false : block.open; };
  const lines = tagsToText(html.replace(/<img\b/gi, `${PICTURE}<img`)).split("\n").flatMap(quoteBlocksOnOwnLine).map((line) => {
    const at = line.search(/[^\s\uFDD0\uFDD1]/);
    read(at < 0 ? line : line.slice(0, at));
    const mark = (at >= 0 ? block.open : line.includes(QUOTED)) ? QUOTED : "";
    if (at >= 0) read(line.slice(at));
    return mark + (mark && line.includes(PICTURE) ? PICTURE : "") + withoutQuoteMarks(line).replace(/^[ \t]+/, "");
  });
  return markPlainQuotes(tidyLines(lines.join("\n")));
}

/** What the sender wrote in a message: its pieces as text, without the quote a reply carries. */
export function messageBody(pieces: readonly BodyPiece[]): string {
  const clean = pieces.map(({ text, isHtml }) => {
    const plain = withoutQuoteMarks(text).replace(/\r\n?/g, "\n");
    return isHtml ? shownHtml(withoutComments(dropBlocks(plain)), styleRules(plain)) : plain;
  });
  const html = markQuoteBlocks(clean, (piece) => pieces[piece]!.isHtml);
  const block = { open: false };
  return withoutReplyQuote(clean.map((text, i) => pieces[i]!.isHtml ? htmlPieceToLines(html[i]!, block) : markPlainQuotes(text)).join("\n\n"));
}

/** `html` without its comments, up to the last one that closes. */
function withoutComments(html: string): string {
  const end = html.lastIndexOf("-->");
  return end === -1 ? html : html.slice(0, end + 3).replace(/<!--[\s\S]*?-->/g, "") + html.slice(end + 3);
}

function withoutReplyQuote(text: string): string {
  const lines = text.split("\n");
  // The first quoted line and the first line of the sender's own below each line.
  const nextQuoted = lines.map(() => Infinity);
  const nextOwn = lines.map(() => Infinity);
  for (let i = lines.length - 2; i >= 0; i--) {
    const below = lines[i + 1]!;
    nextQuoted[i] = isQuoted(below) ? i + 1 : nextQuoted[i + 1]!;
    nextOwn[i] = below.trim() && !isQuoted(below) ? i + 1 : nextOwn[i + 1]!;
  }
  let cut = lines.length;
  let below = lines.length;
  let hasMarkedQuote = false;
  for (let i = 0; i < lines.length; i++) {
    const l = withoutQuoteMarks(lines[i]!).trim();
    if (FORWARD_MARKER.test(l)) return lines.map(withoutQuoteMarks).join("\n").trim();
    if (ORIGINAL_MESSAGE.test(l)) {
      cut = i;
      below = i + 1;
      hasMarkedQuote = nextQuoted[i] !== Infinity;
      break;
    }
    // A long header is wrapped by some clients: "... <ana@example.net>" and "wrote:" on the next line.
    const next = withoutQuoteMarks(lines[i + 1] ?? "").trim();
    // The next line may be a whole header of its own; then this one is the sender's.
    const nextIsWhole = isReplyHeader(next) && (/^(?:On|Am) /.test(next) || !DATE_FIRST.test(l) || (namesSender(next) && !(DATE_ONLY.test(l) && DATE_GOES_ON.test(next))));
    const wrapped = l !== "" && !l.endsWith(":") && next !== "" && !nextIsWhole ? `${l} ${next}` : null;
    const header = isReplyHeader(l) ? l : wrapped !== null && isReplyHeader(wrapped) && namesSender(wrapped) ? wrapped : null;
    if (header === null) continue;
    const end = header === l ? i : i + 1;
    if (nextQuoted[end]! > nextOwn[end]! && !namesSender(header)) continue;
    if (nextQuoted[end] === Infinity && nextOwn[end] === Infinity && !namesSender(header)) continue;
    cut = i;
    below = end + 1;
    hasMarkedQuote = nextQuoted[end] !== Infinity || isQuoted(lines[i]!);
    // A figure right under the header is the quote when ">text" follows it, or when the message has no other quote.
    const figure = nextOwn[end]!;
    if (figure < nextQuoted[end]! && FIGURE.test(lines[figure]!) && (!hasMarkedQuote || COMPACT_QUOTE.test(lines[figure + 1] ?? ""))) {
      lines[figure] = QUOTED + lines[figure];
      hasMarkedQuote = true;
    }
    break;
  }
  const above = ownLines(lines.slice(0, cut));
  const own = hasMarkedQuote ? ownLines(ownLinesBelowHeader(lines.slice(below), above.length > 0)) : [];
  return (own.length === 0 ? above : above.length === 0 ? own : [...above, "", ...own]).join("\n").trim();
}

/** `lines` without '>' quotes, the line that introduces one, a signature, a client's footer and the marks. A quote block under no header stays: its client may mean an indent. */
function ownLines(lines: readonly string[]): string[] {
  const kept: string[] = [];
  for (const line of lines) {
    if (SIGNATURE_LINE.test(line)) break;
    if (isQuoted(line) && plainQuote(line)) {
      if (WROTE_LINE.test(kept.at(-1) ?? "")) kept.pop();
      continue;
    }
    const text = withoutQuoteMarks(line);
    // A mark alone on a line stood for a block with no text: no second blank line.
    if (isQuoted(line) && text === "" && (kept.at(-1) ?? "").trim() === "") continue;
    kept.push(text);
  }
  while (kept.length > 0 && (kept.at(-1)!.trim() === "" || CLIENT_FOOTER.test(kept.at(-1)!.trim()))) kept.pop();
  return kept;
}

/**
 * The unquoted lines under a reply header, blank runs folded: none when they are
 * the signature Gmail puts below a quote, or a message whose client did not mark
 * it as quoted. Text between the header and the first quoted line is such a
 * message when an older header or separator follows it, or when nothing is
 * quoted at all. With no text above the header it stays if an answer follows the
 * last quoted line: then it may be the sender's too.
 */
function ownLinesBelowHeader(tail: string[], repliedAbove: boolean): string[] {
  const isOwn = (l: string): boolean => l.trim() !== "" && !isQuoted(l);
  const last = tail.map(isQuoted).lastIndexOf(true);
  const answer = tail.slice(last + 1).find(isOwn);
  const answered = answer !== undefined && !SIGNATURE_LINE.test(answer);
  const own: string[] = [];
  for (const [i, line] of tail.entries()) {
    if (isQuoted(line)) continue;
    if (ORIGINAL_MESSAGE.test(line.trim()) && !(i < last && answered)) break;
    if (line.trim() === "" && (own.at(-1) ?? "").trim() === "") continue;
    own.push(line);
  }
  if (own.length === 0 || (repliedAbove && SIGNATURE_LINE.test(own[0]!))) return [];
  const first = tail.findIndex((l) => isQuoted(l) && /[^\s>\uFDD0]/.test(l));
  const direct = (first < 0 ? tail : tail.slice(0, first)).filter(isOwn);
  const olderHeader = (line: string | undefined): boolean => {
    const l = withoutQuoteMarks(line ?? "").replace(/^[\s>]+/, "").trim();
    if (ORIGINAL_MESSAGE.test(l) || FORWARD_MARKER.test(l) || /^(?:From|Von|От): .*\S@\S/.test(l)) return true;
    return namesSender(l) && (isReplyHeader(l) || (l.endsWith(":") && /\S@\S/.test(l)));
  };
  // An empty mark right under the header quotes nothing, so the text below it is the sender's.
  const nothingQuoted = first < 0 && tail.slice(0, Math.max(0, tail.findIndex(isQuoted))).some(isOwn);
  // With an answer above, text that stands only between the header and a quote is the quoted mail, and the quote an older one in it.
  const onlyDirect = direct.length > 0 && own.filter(isOwn).length === direct.length;
  const isUnmarkedQuote = nothingQuoted || direct.some(olderHeader) || (repliedAbove && (onlyDirect || (direct.length > 0 && olderHeader(tail[first]))));
  return isUnmarkedQuote && (repliedAbove || !answered) ? [] : own;
}
