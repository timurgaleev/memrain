/**
 * The text an SVG shows, from one forward pass over its markup.
 *
 * Kept: the character data of `<title>`, `<desc>` and `<text>` (with its
 * `<tspan>` and `<textPath>` runs), one line per element, CDATA included.
 * Never kept: anything inside `<script>`, `<style>`, `<foreignObject>` or
 * `<metadata>`, attribute values, comments, processing instructions and
 * doctype declarations (an internal subset declares entities, never text,
 * and no entity it declares is expanded; only the predefined and numeric
 * ones are decoded).
 *
 * Every construct is consumed by its own terminator (`-->`, `]]>`, `?>`, a
 * `>` outside quotes and brackets), so a fake `</script>` inside a comment,
 * a CDATA section or a quoted declaration cannot end a skipped element, and
 * the scan only moves forward: linear in the input. An unterminated
 * construct ends the scan; a stray `<` inside a skipped element can only
 * hide more, never reveal.
 */
import type { TextBudget } from "./budget.ts";
import { decodeEntities } from "./xml.ts";

const TEXT_ELEMENTS = new Set(["title", "desc", "text"]);
const SKIPPED_ELEMENTS = new Set(["script", "style", "foreignobject", "metadata"]);
const TIME_CHECK_EVERY = 1024;

function localName(raw: string): string {
  const name = raw.toLowerCase();
  const colon = name.lastIndexOf(":");
  return colon >= 0 ? name.slice(colon + 1) : name;
}

/** Index just past a markup declaration (`<!DOCTYPE ...>`) that starts at `i`: quotes and `[...]` respected; -1 when unterminated. */
export function declarationEnd(s: string, i: number): number {
  let quote = "";
  let brackets = 0;
  for (let j = i + 2; j < s.length; j++) {
    const ch = s[j]!;
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === "\"" || ch === "'") {
      quote = ch;
    } else if (ch === "<" && s.startsWith("<!--", j)) {
      const end = s.indexOf("-->", j + 4);
      if (end < 0) return -1;
      j = end + 2;
    } else if (ch === "[") {
      brackets++;
    } else if (ch === "]") {
      if (brackets > 0) brackets--;
    } else if (ch === ">" && brackets === 0) {
      return j + 1;
    }
  }
  return -1;
}

/** Index just past a start or end tag that starts at `i` (a `>` outside quotes); -1 when unterminated. */
function tagEnd(s: string, i: number): number {
  let quote = "";
  for (let j = i + 1; j < s.length; j++) {
    const ch = s[j]!;
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === "\"" || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return j + 1;
    }
  }
  return -1;
}

/**
 * Where the first element of an XML document starts, past a BOM, an XML
 * declaration, comments, processing instructions and a doctype. -1 when the
 * prolog is malformed or unterminated.
 */
export function xmlBodyStart(s: string): number {
  let i = s.charCodeAt(0) === 0xFEFF ? 1 : 0;
  for (;;) {
    while (i < s.length && (s[i] === " " || s[i] === "\t" || s[i] === "\n" || s[i] === "\r")) i++;
    if (s.startsWith("<?", i)) {
      const end = s.indexOf("?>", i + 2);
      if (end < 0) return -1;
      i = end + 2;
    } else if (s.startsWith("<!--", i)) {
      const end = s.indexOf("-->", i + 4);
      if (end < 0) return -1;
      i = end + 3;
    } else if (s.startsWith("<!", i)) {
      const end = declarationEnd(s, i);
      if (end < 0) return -1;
      i = end;
    } else {
      return i;
    }
  }
}

/** Push the SVG's visible text into `budget`, one line per text element. */
export function extractSvgText(s: string, budget: TextBudget): void {
  let i = 0;
  let textDepth = 0;
  /** The skipped elements open here; each ends only at its own end tag. */
  const skipped: string[] = [];
  let line = "";
  let steps = 0;
  const keep = () => textDepth > 0 && skipped.length === 0;
  const add = (raw: string) => {
    const t = raw.replace(/\s+/g, " ");
    line += line === "" || line.endsWith(" ") ? t.trimStart() : t;
  };
  const flush = () => {
    const t = line.trim();
    if (t) budget.push(`${t}\n`);
    line = "";
  };
  while (i < s.length) {
    if (++steps % TIME_CHECK_EVERY === 0) budget.checkTime();
    // Past the cap nothing more is kept, so nothing more is read.
    if (line.length > budget.remaining) break;
    const lt = s.indexOf("<", i);
    const textEnd = lt < 0 ? s.length : lt;
    if (textEnd > i) {
      if (keep()) add(decodeEntities(s.slice(i, textEnd)));
      i = textEnd;
      continue;
    }
    let end: number;
    if (s.startsWith("<!--", i)) {
      end = s.indexOf("-->", i + 4);
      if (end < 0) break;
      i = end + 3;
    } else if (s.startsWith("<![CDATA[", i)) {
      end = s.indexOf("]]>", i + 9);
      if (end < 0) break;
      if (keep()) add(s.slice(i + 9, end));
      i = end + 3;
    } else if (s.startsWith("<?", i)) {
      end = s.indexOf("?>", i + 2);
      if (end < 0) break;
      i = end + 2;
    } else if (s.startsWith("<!", i)) {
      end = declarationEnd(s, i);
      if (end < 0) break;
      i = end;
    } else if (s.startsWith("</", i)) {
      end = tagEnd(s, i);
      if (end < 0) break;
      const name = localName(s.slice(i + 2, end - 1).trim());
      if (skipped.length > 0) {
        if (skipped.at(-1) === name) skipped.pop();
      } else if (TEXT_ELEMENTS.has(name) && textDepth > 0) {
        textDepth--;
        if (textDepth === 0) flush();
      }
      i = end;
    } else if (/[a-z_:]/i.test(s[i + 1] ?? "")) {
      end = tagEnd(s, i);
      if (end < 0) break;
      const inner = s.slice(i + 1, end - 1);
      const selfClosing = inner.endsWith("/");
      const name = localName(/^[^\s/>]+/.exec(inner)?.[0] ?? "");
      if (!selfClosing) {
        if (SKIPPED_ELEMENTS.has(name)) skipped.push(name);
        else if (TEXT_ELEMENTS.has(name) && skipped.length === 0) {
          if (textDepth === 0) flush();
          textDepth++;
        }
      }
      i = end;
    } else {
      // A lone `<` is text.
      if (keep()) add("<");
      i++;
    }
  }
  flush();
}
