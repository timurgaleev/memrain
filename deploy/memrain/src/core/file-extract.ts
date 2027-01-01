/**
 * Plain text out of the document files people keep: PDF, Word, Excel and
 * PowerPoint (OOXML and the 97-2003 binary formats), Outlook messages (.msg),
 * their OpenDocument twins, RTF, HTML, CSV, SVG (the text it shows) and plain text. Pages, sheets and
 * slides are headed `## Page <n>`, `## Sheet: <name>` and `## Slide <n>` so a
 * reader (and the chunker) can tell where text sits.
 *
 * The format is sniffed from the bytes first (PDF, ZIP and compound-file
 * magic, the ZIP's part names or the compound file's stream names, `{\rtf`)
 * and from the file name only for text formats, so a misnamed file is read as
 * what it is. Caps bound every run: input bytes, output characters, parts,
 * rows per sheet, unpacked bytes per archive part and per archive, wall-clock
 * time and memory. PDF, Office/ODF, Outlook and RTF files are parsed in a
 * child process (file-extract/isolate.ts) that is killed at the deadline or
 * the memory cap; text formats are read in this process. A
 * file that cannot be read (encrypted, damaged, too large, unsupported, no
 * text layer, no text before a cap) comes back as `{ ok: false, code, reason }`; this function
 * never throws.
 *
 * Extraction only produces text. Callers still send it through the usual
 * write path (secret scan, quarantine, write gate) like any other page body.
 */
import { extname } from "node:path";
import { looksBinary } from "./binary-guard.ts";
import { wellFormForText } from "./well-form.ts";
import { decodeCharset } from "./connectors/mime-text.ts";
import { ExtractFailure, type ExtractFailureCode, type ExtractLimits, TextBudget } from "./file-extract/budget.ts";
import { CompoundFile, isCompoundFile } from "./file-extract/cfb.ts";
import { extractDoc } from "./file-extract/doc.ts";
import { extractMsg, isMsg } from "./file-extract/msg.ts";
import { extractOffice, officeFormat, type OfficeFormat } from "./file-extract/office.ts";
import { runIsolated } from "./file-extract/isolate.ts";
import { extractPpt } from "./file-extract/ppt.ts";
import { extractRtf } from "./file-extract/rtf.ts";
import { walkXml } from "./file-extract/xml.ts";
import { extractSvgText, xmlBodyStart } from "./file-extract/svg.ts";
import { extractXls } from "./file-extract/xls.ts";
import { isZip, ZipArchive } from "./file-extract/zip.ts";

export type { ExtractFailureCode, ExtractLimits };

/** The Office 97-2003 binary formats and Outlook messages, all inside a compound file. */
export type CompoundFormat = "doc" | "xls" | "ppt" | "msg";

export type ExtractFormat = "pdf" | OfficeFormat | CompoundFormat | "rtf" | "html" | "csv" | "svg" | "text";

export type ExtractResult =
  | { ok: true; text: string; format: ExtractFormat; parts: number; truncated: boolean }
  | { ok: false; code: ExtractFailureCode; reason: string; format?: ExtractFormat };

export const DEFAULT_EXTRACT_LIMITS: Readonly<ExtractLimits> = {
  maxBytes: 20 * 1024 * 1024,
  maxChars: 2_000_000,
  maxParts: 500,
  maxRows: 5_000,
  timeoutMs: 30_000,
  maxMemoryMb: 512,
};

const LIMIT_ENV: Readonly<Record<keyof ExtractLimits, string>> = {
  maxBytes: "MEMRAIN_FILE_EXTRACT_MAX_BYTES",
  maxChars: "MEMRAIN_FILE_EXTRACT_MAX_CHARS",
  maxParts: "MEMRAIN_FILE_EXTRACT_MAX_PARTS",
  maxRows: "MEMRAIN_FILE_EXTRACT_MAX_ROWS",
  timeoutMs: "MEMRAIN_FILE_EXTRACT_TIMEOUT_MS",
  maxMemoryMb: "MEMRAIN_FILE_EXTRACT_MAX_MEMORY_MB",
};

/** The caps from the environment; a missing or malformed value keeps its default. */
export function extractLimitsFromEnv(env: Record<string, string | undefined> = process.env): ExtractLimits {
  const out = { ...DEFAULT_EXTRACT_LIMITS };
  for (const key of Object.keys(LIMIT_ENV) as Array<keyof ExtractLimits>) {
    const raw = (env[LIMIT_ENV[key]] ?? "").trim();
    const n = Number(raw);
    if (raw !== "" && Number.isSafeInteger(n) && n > 0) out[key] = n;
  }
  return out;
}

/**
 * Raised whenever the extractor learns to read another format. An
 * `unsupported` refusal names the revision it was made under, so a caller that
 * keeps refusals of unchanged files (a folder source) reads them again once
 * the extractor can do more.
 */
export const EXTRACT_FORMATS_REVISION = 2;
const REVISION_NOTE = ` (extractor formats r${EXTRACT_FORMATS_REVISION})`;

/** An `unsupported` refusal's text, marked with the formats revision it was made under. */
export function withFormatsRevision(reason: string): string {
  return `${reason}${REVISION_NOTE}`;
}

/** The caps a file was read under, named in a refusal so a raised one reads it again (refusalIsStale). */
function capsNote(limits: ExtractLimits): string {
  return `(at most ${limits.maxParts} pages, sheets or slides, ${limits.maxRows} rows, ${limits.maxChars} characters)`;
}

/** Kept with a file whose first part was stored, so a raised cap reads it again (capsRaised). */
export function cutNote(limits: ExtractLimits = extractLimitsFromEnv()): string {
  return `only the first part of the file is stored ${capsNote(limits)}`;
}

/** Whether a cap is higher now than the ones named in `note` (cutNote). */
export function capsRaised(note: string | null | undefined, limits: ExtractLimits = extractLimitsFromEnv()): boolean {
  const m = /\(at most (\d+) pages, sheets or slides, (\d+) rows, (\d+) characters\)/.exec(note ?? "");
  return m !== null && (limits.maxParts > Number(m[1]) || limits.maxRows > Number(m[2]) || limits.maxChars > Number(m[3]));
}

/** A `cut_short` refusal's text. */
function cutShortReason(limits: ExtractLimits): string {
  return `no text in the part of the file that is read ${capsNote(limits)}`;
}

/** Why the first part of a long file does not replace the page that is there (cut-text.ts). */
export function cutTextRefusal(limits: ExtractLimits = extractLimitsFromEnv()): string {
  return `the file is longer than the limit and only its first part was read ${capsNote(limits)}, so the page was left as it is; `
    + `to store the whole file, raise ${LIMIT_ENV.maxChars}, ${LIMIT_ENV.maxParts} or ${LIMIT_ENV.maxRows}`;
}

/** Kept with a file of an earlier version that was read once more and is stored in full. */
export const WHOLE_NOTE = "the whole file is stored";

const PAGE_WAS_EDITED = "The page was changed after this file was stored on it";
/** Why an import leaves a page alone that was edited since the last one (cut-text.ts). */
export const EDITED_PAGE_REFUSAL = `${PAGE_WAS_EDITED}, so the page was left as it is and the file's text was not stored. `
  + "To take the text of the file, copy what you want to keep from the page, delete the page and import again.";

/** Whether a refusal is that one, also in the words of another version. */
export const isEditedPageRefusal = (reason: string | null | undefined): boolean => (reason ?? "").startsWith(PAGE_WAS_EDITED);

/**
 * True for a refusal the same bytes may no longer get: an `unsupported` one
 * made before the extractor learned its current formats, or one of a file cut
 * under other caps than `limits`.
 */
export function refusalIsStale(code: string | null | undefined, reason: string | null | undefined, limits: ExtractLimits = extractLimitsFromEnv()): boolean {
  if (code === "cut_short" || code === "page_shrink_refused") return !(reason ?? "").includes(capsNote(limits));
  return code === "unsupported" && !(reason ?? "").endsWith(REVISION_NOTE);
}

/** Formats that need converting; text, CSV and HTML are already readable as text. */
const DOCUMENT_FORMATS: ReadonlySet<ExtractFormat> = new Set(["pdf", "docx", "xlsx", "pptx", "odt", "ods", "odp", "doc", "xls", "ppt", "msg", "rtf", "svg"]);

const TEXT_EXTENSIONS: Readonly<Record<string, ExtractFormat>> = {
  ".html": "html",
  ".htm": "html",
  ".xhtml": "html",
  ".csv": "csv",
  ".tsv": "csv",
};

const OOXML_EXTENSIONS: Readonly<Record<string, OfficeFormat>> = { ".docx": "docx", ".xlsx": "xlsx", ".pptx": "pptx" };

function isPdf(bytes: Uint8Array): boolean {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 1024));
  return head.includes("%PDF-");
}

/** An SVG document: `<svg` as the first element. */
function isSvg(bytes: Uint8Array): boolean {
  // A prolog longer than this (comments, a doctype) is not taken for an SVG's unless the name says .svg.
  const head = new TextDecoder("utf-8").decode(bytes.subarray(0, 65_536));
  const at = xmlBodyStart(head);
  return at >= 0 && /^<svg[\s>]/i.test(head.slice(at, at + 5));
}

function isRtf(bytes: Uint8Array): boolean {
  return new TextDecoder("latin1").decode(bytes.subarray(0, 5)) === "{\\rtf";
}

/** `encrypted` marks a password-protected OOXML package, which Office saves inside a compound file. */
type Detected =
  | { format: OfficeFormat; zip: ZipArchive }
  | { format: CompoundFormat; cfb: CompoundFile }
  | { format: ExtractFormat; encrypted?: true };

/** What a compound file holds, told by its streams; null for one that is no document (an installer, a thumbnail cache). */
function detectCompound(bytes: Uint8Array, ext: string): Detected | null {
  // A container too damaged to list is refused as damaged, whatever its name says.
  const cfb = CompoundFile.open(bytes);
  // Office's encrypted package: both streams, named by the extension since the package's type is itself
  // encrypted; a Word file when the name says nothing.
  if (cfb.has("EncryptionInfo") && cfb.has("EncryptedPackage")) return { format: OOXML_EXTENSIONS[ext] ?? "docx", encrypted: true };
  if (cfb.has("WordDocument")) return { format: "doc", cfb };
  if (cfb.has("Workbook") || cfb.has("Book")) return { format: "xls", cfb };
  if (cfb.has("PowerPoint Document")) return { format: "ppt", cfb };
  if (isMsg(cfb)) return { format: "msg", cfb };
  return null;
}

function detect(bytes: Uint8Array, filename: string, budget: TextBudget): Detected | null {
  const ext = extname(filename).toLowerCase();
  if (isPdf(bytes)) return { format: "pdf" };
  if (isZip(bytes)) {
    const zip = ZipArchive.open(bytes);
    const format = officeFormat(zip, budget);
    return format ? { format, zip } : null;
  }
  if (isCompoundFile(bytes)) return detectCompound(bytes, ext);
  if (isRtf(bytes)) return { format: "rtf" };
  if (looksBinary(bytes)) return null;
  if (ext === ".svg" || isSvg(bytes)) return { format: "svg" };
  return { format: TEXT_EXTENSIONS[ext] ?? "text" };
}

/**
 * The document format these bytes hold when they need converting (PDF,
 * Office, ODF, Outlook, RTF), or null for text and for binaries nothing here reads.
 * A damaged ZIP is reported by its extension so the caller gets a reason
 * instead of a generic "binary file".
 */
export function documentFormat(bytes: Uint8Array, filename: string): ExtractFormat | null {
  const budget = new TextBudget(DEFAULT_EXTRACT_LIMITS);
  try {
    const found = detect(bytes, filename, budget);
    return found && DOCUMENT_FORMATS.has(found.format) ? found.format : null;
  } catch {
    const ext = extname(filename).toLowerCase().slice(1);
    return DOCUMENT_FORMATS.has(ext as ExtractFormat) ? (ext as ExtractFormat) : null;
  }
}

/** Files whose parsing does real work (decompression, pdf.js, binary records) and so runs in a child process. */
function parsedInChild(bytes: Uint8Array): boolean {
  return isPdf(bytes) || isZip(bytes) || isCompoundFile(bytes) || isRtf(bytes);
}

export async function extractText(bytes: Uint8Array, filename: string, opts: Partial<ExtractLimits> = {}): Promise<ExtractResult> {
  const r = await extractChecked(bytes, filename, { ...extractLimitsFromEnv(), ...definedLimits(opts) });
  return !r.ok && r.code === "unsupported" ? { ...r, reason: withFormatsRevision(r.reason) } : r;
}

async function extractChecked(bytes: Uint8Array, filename: string, limits: ExtractLimits): Promise<ExtractResult> {
  if (bytes.byteLength > limits.maxBytes) {
    return { ok: false, code: "oversize", reason: `the file is ${bytes.byteLength} bytes, over the ${limits.maxBytes}-byte extraction cap` };
  }
  if (bytes.byteLength === 0) return { ok: false, code: "empty", reason: "the file is empty" };
  if (parsedInChild(bytes)) return runIsolated(bytes, filename, limits);
  return extractInProcess(bytes, filename, limits);
}

/** Loads the parser a file's format needs (pdf.js for a PDF) without reading the file. */
export async function loadExtractorFor(bytes: Uint8Array): Promise<void> {
  if (isPdf(bytes)) await (await import("unpdf")).getResolvedPDFJS();
}

/**
 * The extraction itself, in the calling process. The child process runs it
 * for documents; `extractText` runs it directly only for text formats.
 */
export async function extractInProcess(bytes: Uint8Array, filename: string, limits: ExtractLimits): Promise<ExtractResult> {
  const budget = new TextBudget(limits);
  let format: ExtractFormat | undefined;
  try {
    const found = detect(bytes, filename, budget);
    if (!found) return { ok: false, code: "unsupported", reason: "not a supported document format" };
    format = found.format;
    const parts = await run(found, bytes, budget);
    const text = tidy(budget.text());
    // A reader stops at the cap, and only the text it no longer pushed would have marked the cut.
    const truncated = budget.truncated || budget.full;
    if (text === "") {
      if (truncated) return { ok: false, code: "cut_short", reason: cutShortReason(limits), format };
      const reason = format === "pdf" ? "the PDF has no text layer (scanned pages are not read)" : "the file holds no text";
      return { ok: false, code: "empty", reason, format };
    }
    return { ok: true, text, format, parts, truncated };
  } catch (e) {
    if (e instanceof ExtractFailure) return { ok: false, code: e.code, reason: e.message, ...(format ? { format } : {}) };
    console.error("file-extract: unexpected error:", e instanceof Error ? e.message.slice(0, 500) : e);
    return { ok: false, code: "corrupt", reason: "the file could not be read", ...(format ? { format } : {}) };
  }
}

function definedLimits(opts: Partial<ExtractLimits>): Partial<ExtractLimits> {
  return Object.fromEntries(Object.entries(opts).filter(([, v]) => typeof v === "number" && v > 0));
}

async function run(found: Detected, bytes: Uint8Array, budget: TextBudget): Promise<number> {
  if ("zip" in found) return extractOffice(found.zip, found.format, budget);
  if ("cfb" in found) return extractCompound(found.cfb, found.format, budget);
  if (found.encrypted) throw new ExtractFailure("encrypted", "the document is password-protected");
  switch (found.format) {
    case "pdf":
      return extractPdf(bytes, budget);
    case "rtf":
      return extractRtf(bytes, budget);
    case "html":
      return extractHtml(bytes, budget);
    case "csv":
      return extractCsv(bytes, budget);
    case "svg":
      return extractSvg(bytes, budget);
    case "text":
      budget.push(decodeText(bytes));
      return 1;
    default:
      throw new ExtractFailure("corrupt", "the document could not be opened");
  }
}

function extractCompound(cfb: CompoundFile, format: CompoundFormat, budget: TextBudget): number {
  switch (format) {
    case "doc":
      return extractDoc(cfb, budget);
    case "xls":
      return extractXls(cfb, budget);
    case "ppt":
      return extractPpt(cfb, budget);
    case "msg":
      return extractMsg(cfb, budget, (html) => extractHtmlText(html, budget));
  }
}

/**
 * A text file's characters. One that is not UTF-8 was most likely saved by an
 * older Windows program: windows-1251 when it holds runs of its letters
 * (Cyrillic), else windows-1252 (ä, ö, ü, ß). A UTF-8 file with a damaged
 * byte stays UTF-8.
 */
export function decodeText(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Not clean UTF-8.
  }
  const text = new TextDecoder("utf-8").decode(bytes);
  if ((text.match(/[^\0-\x7F\uFFFD]/g)?.length ?? 0) >= (text.match(/\uFFFD/g)?.length ?? 0)) return text;
  const western = new TextDecoder("windows-1252").decode(bytes);
  // shortcut: other scripts' code pages (Greek, Turkish) read as one of these two, add them when such a file is seen.
  return /[\xC0-\xFF]{3}/.test(western) ? decodeCharset(bytes, "windows-1251") : western;
}

function extractCsv(bytes: Uint8Array, budget: TextBudget): number {
  const lines = decodeText(bytes).split(/\r?\n/);
  if (lines.length > budget.limits.maxRows) budget.markTruncated();
  budget.push(lines.slice(0, budget.limits.maxRows).join("\n"));
  return 1;
}

/** The text an SVG shows (file-extract/svg.ts); a malformed prolog is refused. */
function extractSvg(bytes: Uint8Array, budget: TextBudget): number {
  const xml = decodeText(bytes);
  const start = xmlBodyStart(xml);
  if (start < 0) throw new ExtractFailure("corrupt", "the SVG's prolog is malformed");
  extractSvgText(xml.slice(start), budget);
  return 1;
}

const HTML_RAW_TEXT = new Set(["script", "style", "noscript", "template"]);
const HTML_BLOCKS = new Set([
  "p", "div", "br", "hr", "tr", "table", "ul", "ol", "dl", "dt", "dd", "section", "article", "header",
  "footer", "main", "nav", "aside", "blockquote", "pre", "figure", "figcaption", "title", "address",
]);

function extractHtml(bytes: Uint8Array, budget: TextBudget): number {
  extractHtmlText(decodeText(bytes), budget);
  return 1;
}

function extractHtmlText(html: string, budget: TextBudget): void {
  walkXml(html, {
    open: (name) => {
      const heading = /^h([1-6])$/.exec(name);
      if (heading) budget.push(`\n\n${"#".repeat(Number(heading[1]))} `);
      else if (name === "li") budget.push("\n- ");
      else if (HTML_BLOCKS.has(name)) budget.push("\n");
    },
    close: (name) => {
      if (name === "td" || name === "th") budget.push("\t");
      else if (/^h[1-6]$/.test(name) || HTML_BLOCKS.has(name)) budget.push("\n");
    },
    text: (t) => budget.push(t.replace(/\s+/g, " ")),
  }, budget, { lowerCase: true, rawText: HTML_RAW_TEXT });
}

async function extractPdf(bytes: Uint8Array, budget: TextBudget): Promise<number> {
  const { getDocumentProxy } = await import("unpdf");
  let doc: Awaited<ReturnType<typeof getDocumentProxy>>;
  try {
    // A plain Uint8Array copy: pdf.js refuses a Buffer and may take ownership
    // of the buffer it is handed.
    doc = await beforeDeadline(getDocumentProxy(new Uint8Array(bytes), {
      disableFontFace: true,
      useSystemFonts: false,
      stopAtErrors: false,
      verbosity: 0,
    }), budget);
  } catch (e) {
    throw pdfFailure(e);
  }
  try {
    const total = doc.numPages;
    const pages = Math.min(total, budget.limits.maxParts);
    if (total > pages) budget.markTruncated();
    let read = 0;
    const found: Array<{ blank: boolean; written: string }> = [];
    let textChars = 0;
    for (let n = 1; n <= pages; n++) {
      budget.checkTime();
      const page = await beforeDeadline(doc.getPage(n), budget);
      const content = await beforeDeadline(page.getTextContent(), budget);
      const text = content.items
        .map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : ""))
        .join("")
        .trim();
      page.cleanup();
      read++;
      const written = `## Page ${n}\n\n${text}\n\n`;
      found.push({ blank: text === "", written });
      if (text !== "") textChars += written.length;
      if (textChars >= budget.limits.maxChars) break;
    }
    // A scan with no text at all is an empty document, not a list of pages.
    if (textChars === 0) return read;
    // Text first: the heading of a page without any takes only the room the text leaves.
    let room = budget.limits.maxChars - textChars;
    for (const page of found) {
      if (page.blank) {
        if (page.written.length > room) {
          budget.markTruncated();
          continue;
        }
        room -= page.written.length;
      }
      budget.push(page.written);
    }
    return read;
  } catch (e) {
    throw pdfFailure(e);
  } finally {
    void doc.loadingTask.destroy().catch(() => {});
  }
}

function pdfFailure(e: unknown): ExtractFailure {
  if (e instanceof ExtractFailure) return e;
  const name = e instanceof Error ? e.name : "";
  if (name === "PasswordException") return new ExtractFailure("encrypted", "the PDF is password-protected");
  if (name === "InvalidPDFException" || name === "MissingPDFException" || name === "FormatError") {
    return new ExtractFailure("corrupt", "the PDF is damaged or not a PDF");
  }
  console.error("file-extract: pdf.js error:", e instanceof Error ? `${name}: ${e.message.slice(0, 500)}` : e);
  return new ExtractFailure("corrupt", "the PDF could not be read");
}

/** Race a step against the run's deadline, so a slow page cannot hold the caller. */
async function beforeDeadline<T>(p: Promise<T>, budget: TextBudget): Promise<T> {
  const left = budget.deadline - Date.now();
  if (left <= 0) throw new ExtractFailure("timeout", `extraction ran past ${budget.limits.timeoutMs} ms`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ExtractFailure("timeout", `extraction ran past ${budget.limits.timeoutMs} ms`)), left);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Normalise extracted text: LF line ends, no control characters (Postgres
 * jsonb refuses U+0000), no trailing spaces, at most one blank line in a row,
 * and no lone surrogates.
 */
function tidy(raw: string): string {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let blank = 0;
  for (const line of lines) {
    const clean = stripControls(line).trimEnd();
    if (clean === "") {
      blank++;
      if (blank > 1) continue;
    } else {
      blank = 0;
    }
    out.push(clean);
  }
  return wellFormForText(out.join("\n").trim());
}

function stripControls(s: string): string {
  let out = "";
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09) || c === 0x7F) {
      out += s.slice(start, i);
      start = i + 1;
    }
  }
  return start === 0 ? s : out + s.slice(start);
}
