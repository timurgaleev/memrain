/** HTML as text, for every connector: indexOf scans only, so hostile markup stays linear. */

const DROPPED_BLOCKS = ["script", "style", "head", "noscript", "template"];
const BREAK_TAGS = new Set(["br", "p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "table"]);
const HTML_TAGS = new Set([
  ...BREAK_TAGS, "html", "body", "span", "a", "b", "i", "u", "s", "em", "strong", "small", "big", "sub", "sup", "font",
  "ul", "ol", "dl", "dt", "dd", "td", "th", "thead", "tbody", "tfoot", "col", "colgroup", "caption", "center",
  "img", "hr", "pre", "code", "blockquote", "section", "article", "header", "footer", "nav", "main", "meta", "link",
  "title", "label", "button", "input", "form", "select", "option", "textarea", "wbr", "abbr", "cite", "q", "mark",
  "del", "ins", "figure", "figcaption", "picture", "source", "svg", "path", "style", "script", "head", "noscript", "template",
]);
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

/** ASCII-only lowercase, so every index into it is an index into the original. */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, c => c.toLowerCase());
}

/** A tag name ends at whitespace, `>` or `/`: `<scripture>` is not `<script`. */
function endsTagName(text: string, at: number): boolean {
  const c = text[at];
  return c === undefined || c === ">" || c === "/" || c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
}

/** Next `<tag` at or after `from` whose name ends there, or -1. */
function findOpen(lower: string, tag: string, from: number): number {
  let at = lower.indexOf(`<${tag}`, from);
  while (at !== -1 && !endsTagName(lower, at + tag.length + 1)) at = lower.indexOf(`<${tag}`, at + 1);
  return at;
}

export function dropBlocks(html: string): string {
  const lower = asciiLower(html);
  // Each tag's next opening, recomputed only once the scan has passed it, so
  // the whole pass stays linear however the blocks interleave.
  const next = new Map(DROPPED_BLOCKS.map(t => [t, findOpen(lower, t, 0)]));
  let out = "";
  let from = 0;
  for (;;) {
    let at = -1;
    let tag = "";
    for (const t of DROPPED_BLOCKS) {
      let pos = next.get(t)!;
      if (pos !== -1 && pos < from) {
        pos = findOpen(lower, t, from);
        next.set(t, pos);
      }
      if (pos !== -1 && (at === -1 || pos < at)) {
        at = pos;
        tag = t;
      }
    }
    if (at === -1) break;
    out += html.slice(from, at);
    const close = lower.indexOf(`</${tag}`, at);
    if (close === -1) return out;
    const end = lower.indexOf(">", close);
    from = end === -1 ? html.length : end + 1;
  }
  return out + html.slice(from);
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,6});/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
      return Number.isInteger(code) && code > 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** The text of `body` with its tags gone and its breaks as line breaks, its spaces as they are. */
export function tagsToText(body: string): string {
  let out = "";
  let from = 0;
  // Kept between rounds: many "<" before one far ">" must not search to it each time.
  let close = -1;
  while (from < body.length) {
    const open = body.indexOf("<", from);
    if (open === -1) break;
    out += body.slice(from, open);
    if (close < open) close = body.indexOf(">", open);
    // No tag ends from here on, so the rest is text.
    if (close === -1) {
      from = open;
      break;
    }
    // Only a known HTML element, a namespaced Office tag or a comment is markup;
    // `Budget < $5k`, `<baseline>` and `<https://...>` in plain text stay text.
    const head = /^<(!|\/?\s*([a-z][a-z0-9]*)(:[a-z])?)/i.exec(body.slice(open, Math.min(close + 1, open + 40)));
    const name = head?.[2]?.toLowerCase();
    if (!head || (head[1] !== "!" && !HTML_TAGS.has(name!) && head[3] === undefined)) {
      out += "<";
      from = open + 1;
      continue;
    }
    if (name !== undefined && BREAK_TAGS.has(name)) out += "\n";
    from = close + 1;
  }
  out += body.slice(from);
  return decodeEntities(out);
}

/** One space for a run of them, none at the ends of a line, and one blank line at most. */
export function tidyLines(text: string): string {
  return text
    .split("\n")
    .map(line => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function htmlToText(html: string): string {
  return tidyLines(tagsToText(dropBlocks(html)));
}
