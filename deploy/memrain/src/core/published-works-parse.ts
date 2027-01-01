/**
 * Reading a feed or a web page for the published-works catalog: which character
 * set its bytes are in, the works an RSS or Atom feed lists, the feeds a page
 * names, and what one page says about itself. No network and no store.
 *
 * A feed is a small, flat format: entries are found by scanning for their tags
 * rather than by a full XML parser. Scans use indexOf, never a backtracking
 * pattern over the document, so a hostile feed costs linear time.
 */
import { isUtf8 } from "node:buffer";
import { htmlToText } from "./connectors/render.ts";
import { checkUrl } from "./net/guarded-fetch.ts";

const MAX_WORKS_PER_FEED = 200;
const MAX_TITLE_CHARS = 300;
const MAX_NAME_CHARS = 120;
const MAX_NAMES = 10;
const MAX_TAGS = 20;
/** The excerpt an earlier version stored; still what its pages are compared with. */
const MAX_SUMMARY_CHARS = 2_000;
/** A page's share of a work's text: an article of about 10,000 words. What is longer is cut, and the page says so. */
export const MAX_TEXT_CHARS = 60_000;

export type WorkKind = "article" | "podcast" | "video";

export interface Work {
  /** The entry's id or guid, else its link. */
  key: string;
  title: string;
  url: string | null;
  /** ISO date-time, when the feed gives a readable one. */
  published: string | null;
  /** The start of the first description the entry has. */
  summary: string;
  /** The longest text the entry carries, up to MAX_TEXT_CHARS. */
  text?: string;
  /** More text than the cap was there. */
  cut?: boolean;
  /** `text` is the entry's full content or the work's own page, not a description, which may be a part of it. */
  whole?: boolean;
  kind?: WorkKind;
  /** `h:mm:ss` or `m:ss`. */
  duration?: string;
  tags?: string[];
  authors?: string[];
  guests?: string[];
}

export interface ParsedFeed {
  title: string | null;
  /** The blog's or show's own page. */
  home: string | null;
  works: Work[];
  /** The same answer as releases before 2027 read it. */
  earlier?: () => ParsedFeed;
  /** When it was asked for, by the database's clock, in seconds. */
  readAt?: number;
}

// ----------------------------------------------------- bytes to text

function textDecoder(label: string): TextDecoder | null {
  try {
    return new TextDecoder(label as Bun.Encoding);
  } catch {
    return null;
  }
}

/** The charset the answer names: its header, else the document's XML declaration or meta tag. */
function declaredCharset(body: Buffer, contentType: string): string | null {
  const head = body.subarray(0, 4096).toString("latin1");
  return (/charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType)
    ?? /^[\s\u00EF\u00BB\u00BF]*<\?xml\s[^>]*?encoding\s*=\s*["']([\w.:-]+)/i.exec(head)
    ?? /<meta\s[^>]*?charset\s*=\s*["']?([\w.:-]+)/i.exec(head))?.[1] ?? null;
}

/**
 * A feed or a page as text, in the character set it is written in. UTF-8 wins
 * over a label that says otherwise when the bytes are UTF-8: servers often send
 * a wrong default label, and other text is practically never valid UTF-8. Bytes
 * without a usable label read as Windows-1252, as browsers do.
 */
export function decodeBody(body: Buffer, contentType: string): string {
  if (body[0] === 0xff && body[1] === 0xfe) return new TextDecoder("utf-16le").decode(body);
  if (body[0] === 0xfe && body[1] === 0xff) return (textDecoder("utf-16be") ?? new TextDecoder()).decode(body);
  const utf8 = body.toString("utf8");
  if (isUtf8(body)) return utf8;
  // A few damaged characters in UTF-8 text are not another character set.
  const damaged = utf8.split("\uFFFD").length - 1;
  const intact = (utf8.match(/[^\p{ASCII}\uFFFD]/gu) ?? []).length;
  if (intact > damaged) return utf8;
  const label = declaredCharset(body, contentType);
  const named = label ? textDecoder(label) : null;
  return (named && named.encoding !== "utf-8" ? named : new TextDecoder("windows-1252")).decode(body);
}

// --------------------------------------------------------- scanning

const XML_ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|lt|gt|amp|quot|apos);/gi, (whole, name: string) => {
    if (name[0] !== "#") return XML_ENTITIES[name.toLowerCase()] ?? whole;
    const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : "";
  });
}

/** Text content of an element body: CDATA sections verbatim, the rest entity-decoded. */
function elementText(inner: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const start = inner.indexOf("<![CDATA[", from);
    if (start === -1) return out + decodeXml(inner.slice(from));
    const end = inner.indexOf("]]>", start + 9);
    out += decodeXml(inner.slice(from, start)) + inner.slice(start + 9, end === -1 ? inner.length : end);
    if (end === -1) return out;
    from = end + 3;
  }
}

/** A document and the copy its tags are looked for in: lowercase, CDATA and comments blanked, every index the same. */
interface Doc {
  raw: string;
  scan: string;
}

function doc(raw: string): Doc {
  // ASCII letters only: lowercasing "İ" makes two characters of it and would move every index behind it.
  const low = raw.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  let scan = "";
  let from = 0;
  // Each kind's next opening, looked up again only once the scan has passed it, so the pass stays linear.
  let cdata = low.indexOf("<![cdata[");
  let comment = low.indexOf("<!--");
  while (cdata !== -1 || comment !== -1) {
    const isCdata = cdata !== -1 && (comment === -1 || cdata < comment);
    const at = isCdata ? cdata : comment;
    const end = low.indexOf(isCdata ? "]]>" : "-->", at + 4);
    if (end === -1) break;
    scan += low.slice(from, at) + " ".repeat(end + 3 - at);
    from = end + 3;
    if (cdata !== -1 && cdata < from) cdata = low.indexOf("<![cdata[", from);
    if (comment !== -1 && comment < from) comment = low.indexOf("<!--", from);
  }
  return { raw, scan: scan + low.slice(from) };
}

/** Where an opening tag named `name` (any attributes) starts, at or after `from`. */
function findOpen(scan: string, name: string, from: number): number {
  for (let at = scan.indexOf(`<${name}`, from); at !== -1; at = scan.indexOf(`<${name}`, at + 1)) {
    const next = scan[at + name.length + 1];
    if (next === ">" || next === "/" || next === " " || next === "\t" || next === "\n" || next === "\r") return at;
  }
  return -1;
}

interface Element {
  /** The opening tag, `<…>`. */
  tag: string;
  inner: string;
}

/** Every `name` element, outermost scan, at most `limit`. */
function elements(d: Doc, name: string, limit: number): Element[] {
  const out: Element[] = [];
  let from = 0;
  while (out.length < limit) {
    const open = findOpen(d.scan, name, from);
    if (open === -1) break;
    const tagEnd = d.scan.indexOf(">", open);
    if (tagEnd === -1) break;
    const tag = d.raw.slice(open, tagEnd + 1);
    if (tag.endsWith("/>")) {
      out.push({ tag, inner: "" });
      from = tagEnd + 1;
      continue;
    }
    const close = d.scan.indexOf(`</${name}`, tagEnd);
    if (close === -1) break;
    out.push({ tag, inner: d.raw.slice(tagEnd + 1, close) });
    from = close + name.length + 2;
  }
  return out;
}

function first(d: Doc, names: readonly string[]): Element | null {
  for (const n of names) {
    const [el] = elements(d, n, 1);
    if (el) return el;
  }
  return null;
}

const MAX_TAG_CHARS = 8_192;

/** Every opening `name` tag, at most `limit`; for the elements of a web page that are never closed. */
function openTags(d: Doc, name: string, limit: number): string[] {
  const out: string[] = [];
  for (let at = findOpen(d.scan, name, 0); at !== -1 && out.length < limit; at = findOpen(d.scan, name, at + 1)) {
    // A ">" inside a quoted value does not end the tag; a tag whose quote never closes ends at its first ">".
    const piece = d.raw.slice(at, at + MAX_TAG_CHARS);
    const whole = /^<(?:[^<>"']|"[^"]*"|'[^']*')*>/.exec(piece)?.[0];
    const end = piece.indexOf(">");
    if (whole !== undefined) out.push(whole);
    else if (end !== -1) out.push(piece.slice(0, end + 1));
  }
  return out;
}

/** A tag's attributes by lowercase name; the first of a name counts. */
function attributes(tag: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of tag.replace(/^<[^\s/>]*/, "").matchAll(/([^\s=>"'/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    const name = m[1]!.toLowerCase();
    if (!out.has(name)) out.set(name, decodeXml(m[2] ?? m[3] ?? m[4] ?? ""));
  }
  return out;
}

function attr(tag: string, name: string): string | null {
  return attributes(tag).get(name) ?? null;
}

function oneLine(text: string, max: number): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

const lineOf = (el: Element | null, max: number): string => oneLine(htmlToText(elementText(el?.inner ?? "")), max);

/** An http(s) URL without credentials, or null. */
function safeUrl(raw: string | null | undefined, base?: string): string | null {
  if (!raw) return null;
  try {
    return checkUrl(base === undefined ? raw.trim() : new URL(raw.trim(), base).toString()).toString();
  } catch {
    return null;
  }
}

function isoDate(raw: string | null): string | null {
  if (!raw) return null;
  const t = Date.parse(raw.trim());
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// ------------------------------------------------- what a URL gives away

const SENSITIVE_QUERY_KEYS = new Set([
  "token", "key", "auth", "sig", "secret", "apikey", "api_key", "access_token", "pass", "pwd", "password", "expires",
  "signature", "credential", "credentials", "session", "jwt", "private", "auth_token", "feed_token", "subscriber_token",
]);
const SENSITIVE_QUERY_PREFIX = /^(?:x-amz-|x-goog-|amz-|aws-)/;
const PRIVATE_SEGMENTS = new Set(["private", "members", "subscriber", "subscribers", "secret", "patreon-rss"]);
/** Members' feeds of the usual services: `/rss/` or `/feed(s)/` there is always somebody's own address. */
const PRIVATE_FEED_HOST = /(?:^|\.)(?:patreon\.com|memberful\.com|supercast\.com|supportingcast\.fm|glow\.fm|memberspace\.com)$/;
const PUBLIC_ID_PARENTS = new Set(["shows", "show", "episodes", "episode", "commit", "commits", "blob", "tree", "p", "posts", "post", "articles", "article"]);

/** A path segment that is a key rather than a name: a long run of letters and digits nobody would type. */
function opaqueSegment(segment: string, parent: string | undefined): boolean {
  const s = segment.replace(/\.[a-z0-9]{2,4}$/i, "");
  if (s.length < 24 || /^(?:UC|PL|UU|OL|FL)[\w-]{10,64}$/.test(s)) return false;
  const named = parent !== undefined && PUBLIC_ID_PARENTS.has(parent.toLowerCase());
  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s) || /^[0-9a-f]{24,}$/i.test(s)) return !named;
  if (s.includes("-")) return false;
  return /^\w+=*$/.test(s) && (s.length >= 32 || (/[A-Z]/.test(s) && /[a-z]/.test(s) && /\d/.test(s)));
}

/** Whether an address looks like one only its holder should have: a signed or members-only link. */
export function looksPrivate(raw: string): boolean {
  const u = new URL(raw);
  for (const key of u.searchParams.keys()) {
    const k = key.toLowerCase();
    if (SENSITIVE_QUERY_KEYS.has(k) || SENSITIVE_QUERY_PREFIX.test(k)) return true;
  }
  const segments = u.pathname.split("/").filter((s) => s !== "");
  if (PRIVATE_FEED_HOST.test(u.hostname) && segments.some((s) => /^(?:rss|feeds?)$/i.test(s))) return true;
  return segments.some((s, i) => PRIVATE_SEGMENTS.has(s.toLowerCase()) || opaqueSegment(s, segments[i - 1]));
}

/** An address to show for an audio file: without its query, and none at all when it may be somebody's own. */
function audioUrl(raw: string | null): string | null {
  const url = safeUrl(raw);
  if (url === null || looksPrivate(url)) return null;
  const u = new URL(url);
  u.search = "";
  u.hash = "";
  return u.toString();
}

const YOUTUBE_ID = /^[\w-]{11}$/;

/** The id of the one video a YouTube address opens, or null. */
export function youtubeVideoId(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^(?:www|m|music)\./, "");
  const parts = u.pathname.split("/");
  const id = host === "youtu.be" ? parts[1]
    : host !== "youtube.com" && host !== "youtube-nocookie.com" ? null
      : parts[1] === "watch" ? u.searchParams.get("v")
        : ["shorts", "live", "embed", "v"].includes(parts[1] ?? "") ? parts[2] : null;
  return id && YOUTUBE_ID.test(id) ? id : null;
}

// --------------------------------------------------------- feed entries

// Tags of a web page htmlToText leaves as text, since in a mail they may be text.
const BLOCK_TAGS = /<\/?(?:iframe|video|audio|object|details|summary|aside|address|fieldset|dialog|figure|hr)(?:[\s/][^<>]*)?>/gi;
const INLINE_TAGS = /<\/?(?:time|kbd|samp|var|tt|strike|data|dfn|bdi|bdo|ruby|rt|rp|nobr|acronym|embed|param|track|canvas|legend|output|meter|progress|slot|object)(?:[\s/][^<>]*)?>/gi;

/** An article's markup as text. */
function articleText(html: string): string {
  return htmlToText(html.replace(BLOCK_TAGS, "\n").replace(INLINE_TAGS, ""));
}

/** The text cut at the cap, on a word. */
export function capText(text: string): { text: string; cut: boolean } {
  if (text.length <= MAX_TEXT_CHARS) return { text, cut: false };
  const head = text.slice(0, MAX_TEXT_CHARS);
  const space = Math.max(head.lastIndexOf(" "), head.lastIndexOf("\n"));
  return { text: (space > MAX_TEXT_CHARS - 200 ? head.slice(0, space) : head).trimEnd(), cut: true };
}

/** `3723`, `62:03`, `1:02:03` or `PT1H2M3S` as `h:mm:ss` or `m:ss`. */
export function readDuration(raw: string): string | undefined {
  const s = raw.trim();
  const iso = /^PT(?:(\d{1,4})H)?(?:(\d{1,5})M)?(?:(\d{1,6})(?:\.\d+)?S)?$/i.exec(s);
  const clock = /^(?:(\d{1,3}):)?(\d{1,3}):(\d{1,2})$/.exec(s);
  const parts = iso ?? clock;
  const total = parts ? Number(parts[1] ?? 0) * 3600 + Number(parts[2] ?? 0) * 60 + Number(parts[3] ?? 0)
    : /^\d{1,6}(?:\.\d+)?$/.test(s) ? Math.floor(Number(s)) : 0;
  if (total <= 0) return undefined;
  const two = (n: number) => String(n).padStart(2, "0");
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  return h > 0 ? `${h}:${two(m)}:${two(total % 60)}` : `${m}:${two(total % 60)}`;
}

/** The people a byline names; a mail address is never one of them. */
function namesIn(raw: string): string[] {
  let s = oneLine(raw, 500);
  const withMail = /^[^\s@]+@[^\s@()]+ ?\(([^()]+)\)$/.exec(s) ?? /^([^<>]+)<[^<>@]*@[^<>@]*>$/.exec(s);
  if (withMail) s = withMail[1]!.trim();
  if (s.includes("@") || /^https?:/i.test(s)) return [];
  // "Ann Lee and Bo Ek" is two people; "Lee, Ann" and "Smith & Sons" stay whole.
  const parts = s.split(/[,;&]| and /i).map((p) => p.trim()).filter((p) => p !== "");
  return (parts.length > 1 && parts.every((p) => /\S\s+\S/.test(p)) ? parts : [s]).map((p) => oneLine(p, MAX_NAME_CHARS)).filter((p) => p !== "");
}

/** Without repeats, whatever the case. */
function distinct(names: readonly string[], max: number): string[] {
  const seen = new Set<string>();
  return names.filter((n) => {
    const key = n.toLowerCase();
    return n !== "" && !seen.has(key) && seen.add(key);
  }).slice(0, max);
}

function peopleOf(d: Doc): { authors: string[]; guests: string[] } {
  const authors: string[] = [];
  const guests: string[] = [];
  for (const el of elements(d, "author", MAX_NAMES)) {
    const name = first(doc(el.inner), ["name"]);
    authors.push(...namesIn(lineOf(name ?? el, 500)));
  }
  for (const tag of ["dc:creator", "itunes:author"]) {
    for (const el of elements(d, tag, MAX_NAMES)) authors.push(...namesIn(lineOf(el, 500)));
  }
  for (const el of elements(d, "podcast:person", MAX_NAMES)) {
    const role = (attr(el.tag, "role") ?? "host").trim().toLowerCase();
    if (role === "guest") guests.push(...namesIn(lineOf(el, 500)));
    else if (role === "host" || role === "author") authors.push(...namesIn(lineOf(el, 500)));
  }
  const known = distinct(authors, MAX_NAMES);
  return { authors: known, guests: distinct(guests, MAX_NAMES).filter((g) => !known.some((a) => a.toLowerCase() === g.toLowerCase())) };
}

function entryLink(d: Doc): string | null {
  for (const el of elements(d, "link", 10)) {
    const href = attr(el.tag, "href");
    const rel = attr(el.tag, "rel");
    if (href !== null && (rel === null || rel === "alternate")) return safeUrl(href);
    if (href === null && el.inner.trim()) return safeUrl(elementText(el.inner));
  }
  return null;
}

/** The longest text the entry has: a feed may carry the article beside its excerpt, in any of these. */
function entryText(d: Doc): { text: string; whole: boolean } {
  let best = { text: "", whole: false };
  for (const name of ["content:encoded", "content", "description", "summary", "media:description"]) {
    const [el] = elements(d, name, 1);
    if (!el) continue;
    const text = articleText(attr(el.tag, "type") === "xhtml" ? el.inner : elementText(el.inner));
    if (text.length > best.text.length) best = { text, whole: name.startsWith("content") };
  }
  return best;
}

interface Enclosure {
  url: string | null;
  type: string;
}

function enclosuresOf(d: Doc): Enclosure[] {
  return [
    ...elements(d, "enclosure", 5).map((el) => attributes(el.tag)).map((a) => ({ url: a.get("url") ?? null, type: a.get("type") ?? "" })),
    ...elements(d, "link", 10).map((el) => attributes(el.tag)).filter((a) => a.get("rel") === "enclosure")
      .map((a) => ({ url: a.get("href") ?? null, type: a.get("type") ?? "" })),
  ];
}

function tagsOf(d: Doc): string[] {
  const all = elements(d, "category", 50).map((el) => {
    const a = attributes(el.tag);
    return oneLine(a.get("label") || a.get("term") || htmlToText(elementText(el.inner)), 60);
  });
  return distinct(all.filter((t) => t.toLowerCase() !== "uncategorized"), MAX_TAGS);
}

/** Parse RSS 2.0, RSS 1.0 or Atom. Throws when the text is none of them. */
export function parseFeed(xml: string, feedUrl?: string): ParsedFeed {
  const d = doc(xml);
  const start = d.scan.slice(0, 4096);
  // Whole tag names: an RSS feed may open with <feedburner:info>.
  const rss = findOpen(start, "rss", 0) !== -1 || findOpen(start, "rdf:rdf", 0) !== -1;
  if (!rss && findOpen(start, "feed", 0) === -1) throw new Error("not an RSS or Atom feed");
  const entryName = rss ? "item" : "entry";
  const firstEntry = findOpen(d.scan, entryName, 0);
  const head = doc(firstEntry === -1 ? xml : xml.slice(0, firstEntry));
  const channelAuthors = peopleOf(head).authors;
  const privateFeed = feedUrl !== undefined && looksPrivate(feedUrl);
  const works: Work[] = [];
  for (const { inner } of elements(d, entryName, MAX_WORKS_PER_FEED)) {
    const e = doc(inner);
    const title = lineOf(first(e, ["title"]), MAX_TITLE_CHARS);
    const link = entryLink(e);
    const idEl = first(e, ["id", "guid"]);
    const id = oneLine(elementText(idEl?.inner ?? ""), 500);
    const key = id || link;
    if (!key || (!title && !link)) continue;
    const audio = enclosuresOf(e).find((x) => /^audio\//i.test(x.type) || /\.(?:mp3|m4a|ogg|opus|aac)(?:\?|$)/i.test(x.url ?? ""));
    const permalink = rss && idEl && (attr(idEl.tag, "ispermalink") ?? "true").toLowerCase() === "true" && /^https?:/i.test(id) ? safeUrl(id) : null;
    const derived = link !== null || privateFeed ? null
      : permalink !== null && !looksPrivate(permalink) ? permalink : audioUrl(audio?.url ?? null);
    const url = link ?? derived;
    const summaryEl = first(e, ["description", "summary", "media:description", "content:encoded", "content"]);
    const length = readDuration(elementText(first(e, ["itunes:duration"])?.inner ?? ""));
    const people = peopleOf(e);
    const full = entryText(e);
    const { text, cut } = capText(full.text);
    works.push({
      key,
      title: title || url!,
      url,
      published: isoDate(elementText(first(e, ["pubdate", "published", "dc:date", "updated"])?.inner ?? "")),
      summary: htmlToText(elementText(summaryEl?.inner ?? "")).slice(0, MAX_SUMMARY_CHARS).trim(),
      text,
      cut,
      whole: full.whole,
      kind: findOpen(e.scan, "yt:videoid", 0) !== -1 || (url !== null && youtubeVideoId(url) !== null)
        || enclosuresOf(e).some((x) => /^video\//i.test(x.type)) ? "video"
        : audio !== undefined || length !== undefined ? "podcast" : "article",
      ...(length !== undefined ? { duration: length } : {}),
      tags: tagsOf(e),
      authors: people.authors.length > 0 ? people.authors : channelAuthors,
      guests: people.guests,
    });
  }
  return { title: lineOf(first(head, ["title"]), MAX_TITLE_CHARS) || null, home: entryLink(head), works };
}

/**
 * A feed as releases before 2027 read it: always as UTF-8, and a tag counted
 * inside a comment or quoted text too. Nothing is stored this way any more. It
 * tells an entry that did not change from one that did, so that an update does
 * not write and embed a catalog again for money (published-works.ts).
 */
export function parseEarlierFeed(body: Buffer): ParsedFeed {
  const xml = body.toString("utf8");
  const was = (raw: string): Doc => ({ raw, scan: raw.toLowerCase() });
  const quoted = (tag: string, name: RegExp): string | null => {
    const m = name.exec(tag);
    return m ? decodeXml(m[1] ?? m[2] ?? "") : null;
  };
  const linkOf = (d: Doc): string | null => {
    for (const el of elements(d, "link", 10)) {
      const href = quoted(el.tag, /\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      const rel = quoted(el.tag, /\srel\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      if (href !== null && (rel === null || rel === "alternate")) return safeUrl(href);
      if (href === null && el.inner.trim()) return safeUrl(elementText(el.inner));
    }
    return null;
  };
  const d = was(xml);
  const entryName = d.scan.slice(0, 4096).includes("<feed") ? "entry" : "item";
  const firstEntry = findOpen(d.scan, entryName, 0);
  const works: Work[] = [];
  for (const { inner } of elements(d, entryName, MAX_WORKS_PER_FEED)) {
    const e = was(inner);
    const title = lineOf(first(e, ["title"]), MAX_TITLE_CHARS);
    const url = linkOf(e);
    const key = oneLine(elementText(first(e, ["id", "guid"])?.inner ?? ""), 500) || url;
    if (!key || (!title && !url)) continue;
    works.push({
      key, title: title || url!, url,
      published: isoDate(elementText(first(e, ["pubdate", "published", "dc:date", "updated"])?.inner ?? "")),
      summary: htmlToText(elementText(first(e, ["description", "summary", "media:description", "content:encoded", "content"])?.inner ?? "")).slice(0, MAX_SUMMARY_CHARS).trim(),
    });
  }
  return { title: lineOf(first(was(firstEntry === -1 ? xml : xml.slice(0, firstEntry)), ["title"]), MAX_TITLE_CHARS) || null, home: null, works };
}

// ------------------------------------------------------------ web pages

/** The feeds a page names in its head, in its order, comment feeds last; at most five. */
export function feedLinks(html: string, pageUrl: string): string[] {
  const found: Array<{ url: string; comments: boolean }> = [];
  for (const tag of openTags(doc(html), "link", 300)) {
    const a = attributes(tag);
    if (!/(?:^|\s)alternate(?:\s|$)/i.test(a.get("rel") ?? "") || !/^application\/(?:rss|atom)\+xml/i.test((a.get("type") ?? "").trim())) continue;
    const url = safeUrl(a.get("href"), pageUrl);
    if (url !== null && !found.some((f) => f.url === url)) found.push({ url, comments: /comment/i.test(`${a.get("title") ?? ""} ${url}`) });
  }
  return [...found.filter((f) => !f.comments), ...found.filter((f) => f.comments)].map((f) => f.url).slice(0, 5);
}

/** The document without the `name` elements, nested ones included. */
function without(d: Doc, name: string): Doc {
  let raw = "";
  let from = 0;
  for (;;) {
    const open = findOpen(d.scan, name, from);
    if (open === -1) break;
    const end = closingEnd(d.scan, name, open);
    if (end === -1) break;
    raw += d.raw.slice(from, open);
    from = end;
  }
  return from === 0 ? d : doc(raw + d.raw.slice(from));
}

/** Where the element opened at `open` ends, counting the same element inside it; -1 when it is never closed. */
function closingEnd(scan: string, name: string, open: number): number {
  let depth = 1;
  let nextOpen = findOpen(scan, name, open + 1);
  let close = scan.indexOf(`</${name}`, open);
  while (close !== -1) {
    if (nextOpen !== -1 && nextOpen < close) {
      depth++;
      nextOpen = findOpen(scan, name, nextOpen + 1);
      continue;
    }
    depth--;
    if (depth === 0) {
      const end = scan.indexOf(">", close);
      return end === -1 ? scan.length : end + 1;
    }
    close = scan.indexOf(`</${name}`, close + 1);
  }
  return -1;
}

/** The longest `name` element's text. */
function longestText(d: Doc, name: string): string {
  let best = "";
  let from = 0;
  for (let n = 0; n < 50; n++) {
    const open = findOpen(d.scan, name, from);
    if (open === -1) break;
    const end = closingEnd(d.scan, name, open);
    if (end === -1) break;
    const text = articleText(d.raw.slice(open, end));
    if (text.length > best.length) best = text;
    from = end;
  }
  return best;
}

export interface PageSnapshot extends Work {
  /** The site's own name. */
  site: string | null;
}

/**
 * What an article's page says about itself: its meta tags, and the text of its
 * longest article (or main) element.
 * shortcut: a page that puts its text in neither gives only its description;
 * read the page's JSON-LD if people meet many of those.
 */
export function readArticlePage(html: string, pageUrl: string): PageSnapshot {
  let d = doc(html);
  for (const name of ["script", "style"]) d = without(d, name);
  const meta = new Map<string, string[]>();
  for (const tag of openTags(d, "meta", 300)) {
    const a = attributes(tag);
    const name = (a.get("property") ?? a.get("name") ?? a.get("itemprop") ?? "").toLowerCase();
    const content = a.get("content")?.trim();
    if (name && content) meta.set(name, [...(meta.get(name) ?? []), content]);
  }
  const one = (...names: string[]) => names.map((n) => meta.get(n)?.[0]).find((v) => v !== undefined) ?? null;
  const time = openTags(d, "time", 50).map((t) => attr(t, "datetime")).find((v) => v);
  let content = d;
  for (const name of ["nav", "aside", "footer", "form", "svg", "button", "noscript", "template"]) content = without(content, name);
  const summary = oneLine(htmlToText(one("og:description", "description", "twitter:description") ?? ""), MAX_SUMMARY_CHARS);
  const { text, cut } = capText(longestText(content, "article") || longestText(content, "main") || summary);
  const canonical = openTags(d, "link", 300).map(attributes).find((a) => a.get("rel")?.toLowerCase() === "canonical")?.get("href");
  const url = safeUrl(canonical, pageUrl);
  // A canonical address of another site is somebody else's claim; the page is what the person named.
  const own = url !== null && new URL(url).hostname === new URL(pageUrl).hostname && new URL(url).pathname !== "/" ? url : pageUrl;
  return {
    key: own,
    title: oneLine(htmlToText(one("og:title", "twitter:title") ?? ""), MAX_TITLE_CHARS) || lineOf(first(d, ["title"]), MAX_TITLE_CHARS) || own,
    url: own,
    published: isoDate(one("article:published_time", "datepublished", "date", "dc.date", "pubdate") ?? time ?? null),
    summary,
    text,
    cut,
    kind: /^video/i.test(one("og:type") ?? "") ? "video" : "article",
    tags: distinct((meta.get("article:tag") ?? []).map((t) => oneLine(t, 60)), MAX_TAGS),
    authors: distinct([...(meta.get("author") ?? []), ...(meta.get("article:author") ?? [])].flatMap(namesIn), MAX_NAMES),
    guests: [],
    site: oneLine(one("og:site_name") ?? "", MAX_TITLE_CHARS) || null,
  };
}

/** What a YouTube video's page says about the video. */
export interface VideoPage extends PageSnapshot {
  /** Null when the page says it can be watched by everybody. */
  refusal: string | null;
}

/** A string the page's own data holds under `key`, decoded. */
function jsonString(html: string, key: string): string | null {
  const at = html.indexOf(`"${key}":"`);
  if (at === -1) return null;
  const start = at + key.length + 3;
  const m = /^"(?:[^"\\]|\\.)*"/s.exec(html.slice(start, start + 100_000));
  try {
    return m ? String(JSON.parse(m[0])) : null;
  } catch {
    return null;
  }
}

export function readVideoPage(html: string, id: string): VideoPage {
  const url = `https://www.youtube.com/watch?v=${id}`;
  const page = readArticlePage(html, url);
  const status = /"playabilityStatus":\{"status":"([A-Z_]+)"/.exec(html)?.[1];
  const d = doc(html);
  const channel = openTags(d, "link", 300).map(attributes).find((a) => a.get("itemprop") === "name")?.get("content") ?? jsonString(html, "ownerChannelName");
  const metaOf = (name: string) => openTags(d, "meta", 300).map(attributes).find((a) => a.get("itemprop")?.toLowerCase() === name)?.get("content") ?? "";
  const { text, cut } = capText((jsonString(html, "shortDescription") ?? page.summary).trim());
  const length = readDuration(metaOf("duration"));
  return {
    ...page,
    key: `yt:video:${id}`,
    url,
    text,
    cut,
    kind: "video",
    tags: [],
    ...(length !== undefined ? { duration: length } : {}),
    authors: channel ? distinct(namesIn(channel), 1) : [],
    site: channel ? oneLine(channel, MAX_NAME_CHARS) : null,
    refusal: html.includes('"isPrivate":true') || status === "LOGIN_REQUIRED" ? "The video is private, or YouTube asks for a sign-in to show it."
      : html.includes('"isUnlisted":true') ? "The video is unlisted: only people with its link can see it. Make it public first."
        : status !== undefined && status !== "OK" ? "YouTube does not play this video: it was removed or is not available here."
          : status === undefined || page.title === url ? "YouTube's page of this video could not be read. Try again later."
            : null,
  };
}

const CHANNEL_ID = "(UC[\\w-]{22})";

/** The channel a YouTube page belongs to, most certain sign first; null when the page names none. */
export function youtubeChannelId(html: string): string | null {
  for (const sign of [`feeds/videos\\.xml\\?channel_id=${CHANNEL_ID}`, `"externalId":"${CHANNEL_ID}"`, `youtube\\.com/channel/${CHANNEL_ID}"`, `"channelId":"${CHANNEL_ID}"`]) {
    const id = new RegExp(sign).exec(html)?.[1];
    if (id) return id;
  }
  return null;
}
