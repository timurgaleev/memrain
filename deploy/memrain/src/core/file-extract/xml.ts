/**
 * A forward-only XML/HTML tag walker for text extraction. It does not build a
 * tree, resolve namespaces, or expand DTD entities (no entity declarations,
 * so no expansion attacks): it reports tags by local name and decoded text in
 * document order, in one linear pass. Malformed markup degrades to text, it
 * never throws; only a callback's `StopWalk` or the budget's deadline ends a
 * walk early.
 */
import { StopWalk, type TextBudget } from "./budget.ts";

export interface XmlHandler {
  /** `name` is the local name (prefix dropped); `attrs` is the raw attribute text. */
  open?: (name: string, attrs: string) => void;
  close?: (name: string) => void;
  text?: (text: string) => void;
}

export interface WalkOptions {
  /** Lower-case every tag name (HTML). */
  lowerCase?: boolean;
  /** Elements whose content is skipped up to their closing tag (HTML `script`, `style`). */
  rawText?: ReadonlySet<string>;
}

const TIME_CHECK_EVERY = 4096;

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  nbsp: "\u00A0",
  ndash: "\u2013",
  mdash: "\u2014",
  hellip: "\u2026",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201C",
  rdquo: "\u201D",
  laquo: "\u00AB",
  raquo: "\u00BB",
  copy: "\u00A9",
  reg: "\u00AE",
  trade: "\u2122",
  euro: "\u20AC",
  bull: "\u2022",
  middot: "\u00B7",
};

function codePoint(n: number): string {
  if (!Number.isInteger(n) || n <= 0 || n > 0x10FFFF || (n >= 0xD800 && n <= 0xDFFF)) return "\uFFFD";
  return String.fromCodePoint(n);
}

export function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,8}));/gi, (m, hex?: string, dec?: string, name?: string) => {
    if (hex !== undefined) return codePoint(Number.parseInt(hex, 16));
    if (dec !== undefined) return codePoint(Number.parseInt(dec, 10));
    return NAMED_ENTITIES[name!.toLowerCase()] ?? m;
  });
}

export function localName(qname: string): string {
  const colon = qname.indexOf(":");
  return colon === -1 ? qname : qname.slice(colon + 1);
}

/**
 * One attribute's decoded value by local name. With `prefixed`, only a
 * namespaced attribute matches, so `attr(a, "id", true)` finds `r:id="rId3"`
 * and skips a plain `id="256"` on the same tag.
 */
export function attr(attrs: string, name: string, prefixed = false): string | undefined {
  let i = 0;
  while (i < attrs.length) {
    const eq = attrs.indexOf("=", i);
    if (eq === -1) return undefined;
    const head = attrs.slice(i, eq).trim();
    const space = Math.max(head.lastIndexOf(" "), head.lastIndexOf("\t"), head.lastIndexOf("\n"), head.lastIndexOf("\r"));
    const key = head.slice(space + 1);
    let j = eq + 1;
    while (j < attrs.length && /\s/.test(attrs[j]!)) j++;
    const quote = attrs[j];
    if (quote !== "\"" && quote !== "'") return undefined;
    const end = attrs.indexOf(quote, j + 1);
    if (end === -1) return undefined;
    if (localName(key) === name && (!prefixed || key.includes(":"))) return decodeEntities(attrs.slice(j + 1, end));
    i = end + 1;
  }
  return undefined;
}

/** Index of the `>` closing the tag opened before `from`, skipping quoted attribute values. */
function tagEnd(s: string, from: number): number {
  let quote = "";
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === "\"" || c === "'") {
      quote = c;
    } else if (c === ">") {
      return i;
    }
  }
  return -1;
}

function skipTo(s: string, marker: string, from: number): number {
  const at = s.indexOf(marker, from);
  return at === -1 ? s.length : at + marker.length;
}

export function walkXml(xml: string, h: XmlHandler, budget: TextBudget, opts: WalkOptions = {}): void {
  try {
    walk(xml, h, budget, opts);
  } catch (e) {
    if (!(e instanceof StopWalk)) throw e;
  }
}

function walk(xml: string, h: XmlHandler, budget: TextBudget, opts: WalkOptions): void {
  const n = xml.length;
  let i = 0;
  let events = 0;
  while (i < n) {
    if (++events % TIME_CHECK_EVERY === 0) budget.checkTime();
    const lt = xml.indexOf("<", i);
    const textEnd = lt === -1 ? n : lt;
    if (textEnd > i && h.text) h.text(decodeEntities(xml.slice(i, textEnd)));
    if (lt === -1) return;
    if (xml.startsWith("<!--", lt)) {
      i = skipTo(xml, "-->", lt + 4);
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      const stop = end === -1 ? n : end;
      if (h.text) h.text(xml.slice(lt + 9, stop));
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      i = skipTo(xml, "?>", lt + 2);
      continue;
    }
    if (xml.startsWith("<!", lt)) {
      i = skipTo(xml, ">", lt + 2);
      continue;
    }
    // An unbalanced quote (sloppy HTML) falls back to the next plain `>`; with
    // no quote left after it, only that one tag scans to the end.
    let gt = tagEnd(xml, lt + 1);
    if (gt === -1) gt = xml.indexOf(">", lt + 1);
    if (gt === -1) return;
    const inner = xml.slice(lt + 1, gt);
    i = gt + 1;
    if (inner.startsWith("/")) {
      const name = localName(inner.slice(1).trim());
      h.close?.(opts.lowerCase ? name.toLowerCase() : name);
      continue;
    }
    const selfClosing = inner.endsWith("/");
    const body = selfClosing ? inner.slice(0, -1) : inner;
    const ws = body.search(/\s/);
    const rawName = localName(ws === -1 ? body : body.slice(0, ws));
    if (rawName === "") continue;
    const name = opts.lowerCase ? rawName.toLowerCase() : rawName;
    h.open?.(name, ws === -1 ? "" : body.slice(ws + 1));
    if (selfClosing) {
      h.close?.(name);
    } else if (opts.rawText?.has(name)) {
      const closing = new RegExp(`</${name}\\s*>`, "gi");
      closing.lastIndex = i;
      const m = closing.exec(xml);
      i = m ? m.index : n;
    }
  }
}
