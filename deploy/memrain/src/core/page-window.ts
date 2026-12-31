export const PAGE_BODY_MAX_BYTES = 256 * 1024;
const MAX_HEADINGS = 200;
const MAX_HEADING_CHARS = 200;

export interface PageWindowOptions {
  offset?: number;
  maxBytes?: number;
}

interface HeadingOffset {
  text: string;
  level: number;
  offset: number;
}

interface HeadingLine {
  text: string;
  level: number;
  /** Character index of the heading line's start, its end (after the newline), and its UTF-8 byte offset. */
  start: number;
  end: number;
  offset: number;
}

/** The heading text without a closing `#` sequence (one preceded by a space, or the whole text). */
function stripClosingHashes(text: string): string {
  const t = text.trim();
  let i = t.length;
  while (i > 0 && t[i - 1] === "#") i--;
  if (i === t.length) return t;
  if (i === 0) return "";
  return t[i - 1] === " " || t[i - 1] === "\t" ? t.slice(0, i).trim() : t;
}

/** A line that cannot be part of a paragraph a setext underline turns into a heading. */
const NOT_PARAGRAPH = /^(?: {4}|\t| {0,3}(?:[>|<]|[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)))/;
/** A thematic break (`***`, `___`, `- - -`): never paragraph text. */
const THEMATIC_BREAK = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:-[ \t]*){3,})\r?\n?$/;

/**
 * ATX and setext headings in body order, outside fenced code blocks, HTML
 * comments and a leading YAML frontmatter block.
 */
function* headingLines(body: string): Generator<HeadingLine> {
  const lines: Array<{ text: string; start: number; end: number; offset: number }> = [];
  for (let at = 0, offset = 0; at < body.length;) {
    const newline = body.indexOf("\n", at);
    const end = newline === -1 ? body.length : newline + 1;
    const text = body.slice(at, end);
    lines.push({ text, start: at, end, offset });
    offset += Buffer.byteLength(text, "utf8");
    at = end;
  }
  let first = 0;
  if (lines[0]?.text.trim() === "---") {
    const close = lines.findIndex((l, i) => i > 0 && (l.text.trim() === "---" || l.text.trim() === "..."));
    if (close !== -1) first = close + 1;
  }
  let fence: { marker: string; length: number } | undefined;
  let comment = false;
  let para = null as { text: string; start: number; offset: number } | null;
  for (const line of lines.slice(first)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line.text);
    if (fence) {
      if (marker && marker[1]![0] === fence.marker && marker[1]!.length >= fence.length &&
        line.text.slice(marker[0].length).trim() === "") fence = undefined;
      continue;
    }
    if (comment) {
      if (line.text.includes("-->")) comment = false;
      para = null;
      continue;
    }
    if (marker) {
      fence = { marker: marker[1]![0]!, length: marker[1]!.length };
      para = null;
      continue;
    }
    const open = line.text.indexOf("<!--");
    if (open !== -1 && !line.text.includes("-->", open + 4)) {
      comment = true;
      para = null;
      continue;
    }
    const heading = /^ {0,3}(#{1,6})(?:[ \t]([^\r\n]*))?\r?\n?$/.exec(line.text);
    if (heading) {
      yield { text: stripClosingHashes(heading[2] ?? ""), level: heading[1]!.length, start: line.start, end: line.end, offset: line.offset };
      para = null;
      continue;
    }
    const underline = /^ {0,3}(=+|-+)[ \t]*\r?\n?$/.exec(line.text);
    if (underline && para) {
      yield { text: para.text, level: underline[1]![0] === "=" ? 1 : 2, start: para.start, end: line.end, offset: para.offset };
      para = null;
      continue;
    }
    const trimmed = line.text.trim();
    if (trimmed === "" || underline || NOT_PARAGRAPH.test(line.text) || THEMATIC_BREAK.test(line.text)) para = null;
    else if (para === null) para = { text: trimmed, start: line.start, offset: line.offset };
    else para.text = `${para.text} ${trimmed}`;
  }
}

function headingOffsets(body: string): { headings: HeadingOffset[]; headings_truncated: boolean } {
  const headings: HeadingOffset[] = [];
  for (const h of headingLines(body)) {
    if (headings.length === MAX_HEADINGS) return { headings, headings_truncated: true };
    headings.push({ text: h.text.slice(0, MAX_HEADING_CHARS), level: h.level, offset: h.offset });
  }
  return { headings, headings_truncated: false };
}

/** Case-insensitive, whitespace-folded heading key; leading `#`s in the asked heading are optional. */
export function normalizeSectionHeading(heading: string): string {
  return heading.replace(/^\s*#{1,6}(?=\s)/, "").replace(/\s+/g, " ").trim().toLowerCase();
}

export interface MarkdownSection {
  heading: string;
  level: number;
  /** Character indexes: heading line start, body start (after the heading line), section end. */
  start: number;
  bodyStart: number;
  end: number;
}

/**
 * The sections headed `heading`: each runs from its heading line to the next
 * heading of the same or a higher level (fewer `#`s), or the end of the body.
 * Headings inside fenced code blocks do not count.
 */
export function findSections(body: string, heading: string): MarkdownSection[] {
  const want = normalizeSectionHeading(heading);
  const all = [...headingLines(body)];
  return all.flatMap((h, i) => {
    if (normalizeSectionHeading(h.text) !== want) return [];
    const next = all.slice(i + 1).find((n) => n.level <= h.level);
    return [{ heading: h.text, level: h.level, start: h.start, bodyStart: h.end, end: next?.start ?? body.length }];
  });
}

/** Up to MAX_HEADINGS heading texts, for a caller whose heading matched nothing. */
export function headingList(body: string): string[] {
  return headingOffsets(body).headings.map((h) => h.text);
}

/** The text from byte `offset`, at most `maxBytes` of it, never cut inside a character. */
export function bodySlice(body: string, offset: number, maxBytes: number) {
  const bytes = Buffer.from(body, "utf8");
  const totalBytes = bytes.length;
  let start = Math.min(offset, totalBytes);
  while (start < totalBytes && (bytes[start]! & 0xc0) === 0x80) start++;
  let end = Math.min(start + maxBytes, totalBytes);
  while (end < totalBytes && (bytes[end]! & 0xc0) === 0x80) end--;
  return {
    body_window: bytes.subarray(start, end).toString("utf8"),
    partial: start > 0 || end < totalBytes,
    offset: start,
    total_bytes: totalBytes,
    next_offset: end < totalBytes ? end : null,
  };
}

export function pageBodyWindow(body: string, options: PageWindowOptions = {}) {
  const totalBytes = Buffer.byteLength(body, "utf8");
  if (options.offset === undefined && options.maxBytes === undefined && totalBytes <= PAGE_BODY_MAX_BYTES) return null;
  const offset = options.offset ?? 0;
  const maxBytes = options.maxBytes ?? PAGE_BODY_MAX_BYTES;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(maxBytes) || maxBytes < 4 || maxBytes > PAGE_BODY_MAX_BYTES) {
    throw new RangeError("page window requires a non-negative byte offset and maxBytes between 4 and 262144");
  }
  return {
    ...bodySlice(body, offset, maxBytes),
    ...headingOffsets(body),
    notice: "This is a page body window. Use page_edit or page_append for changes; do not send an excerpt to page_put.",
  };
}
