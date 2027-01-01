/**
 * Text out of Office Open XML (docx, xlsx, pptx) and OpenDocument (odt, ods,
 * odp) packages: the ZIP is opened by `zip.ts`, the XML parts are walked by
 * `xml.ts`. Only body text is read: no headers, footers, comments, speaker
 * notes, formulas or deleted tracked changes. Sheets and slides are headed
 * `## Sheet: <name>` and `## Slide <n>`. An Excel number is written as its
 * format shows it when that is a date, a time or a percentage
 * (number-format.ts), and SmartArt as a nested list (smartart.ts).
 */
import { ExtractFailure, MAX_ARCHIVE_PART_BYTES, StopWalk, type TextBudget } from "./budget.ts";
import { cellFormats, type NumberFormat, renderNumber } from "./number-format.ts";
import { smartArtLines } from "./smartart.ts";
import { attr, walkXml, type XmlHandler } from "./xml.ts";
import type { ZipArchive } from "./zip.ts";

export type OfficeFormat = "docx" | "xlsx" | "pptx" | "odt" | "ods" | "odp";

/** Max empty columns padded before a value, so a far-right cell cannot inflate a row. */
const MAX_COLUMN_GAP = 256;
/** Cells kept per row (Excel's column limit); repeated-cell markup cannot grow a row past it. */
const MAX_ROW_CELLS = 16_384;

const ODF_MIME: Readonly<Record<string, OfficeFormat>> = {
  "application/vnd.oasis.opendocument.text": "odt",
  "application/vnd.oasis.opendocument.text-template": "odt",
  "application/vnd.oasis.opendocument.spreadsheet": "ods",
  "application/vnd.oasis.opendocument.spreadsheet-template": "ods",
  "application/vnd.oasis.opendocument.presentation": "odp",
  "application/vnd.oasis.opendocument.presentation-template": "odp",
};

const OOXML_ROOT: Readonly<Record<string, OfficeFormat>> = {
  "word/": "docx",
  "xl/": "xlsx",
  "ppt/": "pptx",
};

function part(zip: ZipArchive, name: string): string | undefined {
  return zip.readText(name, MAX_ARCHIVE_PART_BYTES);
}

function requiredPart(zip: ZipArchive, name: string): string {
  const xml = part(zip, name);
  if (xml === undefined) throw new ExtractFailure("corrupt", `the document has no ${name}`);
  return xml;
}

/** Relationship id → archive path, resolved against the part's directory. */
function relationships(zip: ZipArchive, relsPath: string, baseDir: string, budget: TextBudget): Map<string, string> {
  const out = new Map<string, string>();
  const xml = part(zip, relsPath);
  if (xml === undefined) return out;
  walkXml(xml, {
    open: (name, attrs) => {
      if (name !== "Relationship") return;
      const id = attr(attrs, "Id");
      const target = attr(attrs, "Target");
      if (id && target && attr(attrs, "TargetMode") !== "External") out.set(id, resolvePath(baseDir, target));
    },
  }, budget);
  return out;
}

function resolvePath(baseDir: string, target: string): string {
  const segments = target.startsWith("/") ? [] : baseDir.split("/").filter(Boolean);
  for (const seg of target.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") segments.pop();
    else segments.push(seg);
  }
  return segments.join("/");
}

/** The package's format, or null when the ZIP is not an Office or ODF document. */
export function officeFormat(zip: ZipArchive, budget: TextBudget): OfficeFormat | null {
  const mimetype = zip.has("mimetype") ? zip.readText("mimetype", 256)?.trim() : undefined;
  if (mimetype && ODF_MIME[mimetype]) return ODF_MIME[mimetype];
  const main = mainPart(zip, budget);
  for (const [root, format] of Object.entries(OOXML_ROOT)) {
    if (main?.startsWith(root)) return format;
  }
  return null;
}

/** The officeDocument part named by `_rels/.rels`, falling back to the usual names. */
function mainPart(zip: ZipArchive, budget: TextBudget): string | undefined {
  let found: string | undefined;
  const xml = part(zip, "_rels/.rels");
  if (xml !== undefined) {
    walkXml(xml, {
      open: (name, attrs) => {
        if (name === "Relationship" && !found && attr(attrs, "Type")?.endsWith("/officeDocument")) {
          const target = attr(attrs, "Target");
          if (target) found = resolvePath("", target);
        }
      },
    }, budget);
  }
  if (found && zip.has(found)) return found;
  return ["word/document.xml", "xl/workbook.xml", "ppt/presentation.xml"].find((n) => zip.has(n));
}

export function extractOffice(zip: ZipArchive, format: OfficeFormat, budget: TextBudget): number {
  switch (format) {
    case "docx": return docx(zip, budget);
    case "xlsx": return xlsx(zip, budget);
    case "pptx": return pptx(zip, budget);
    default: return odf(zip, format, budget);
  }
}

function dirOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash + 1);
}

function relsPathFor(path: string): string {
  return `${dirOf(path)}_rels/${path.slice(dirOf(path).length)}.rels`;
}

/**
 * `h` over the document as it reads now, each text once: the place a tracked
 * move left is skipped, and of the copies one `AlternateContent` holds (a text
 * box as drawing and as its older picture form) only the first with text is
 * read. `h.text` gets the content of `t` elements alone.
 */
function readOnce(h: Required<XmlHandler>): XmlHandler {
  let hidden = 0;
  let inText = 0;
  // Per open AlternateContent: whether a copy has given text. Per open copy: whether it is skipped.
  const taken: boolean[] = [];
  const skipped: boolean[] = [];
  const take = () => {
    if (taken.length > 0) taken[taken.length - 1] = true;
  };
  return {
    open: (name, attrs) => {
      if (name === "AlternateContent") {
        taken.push(false);
      } else if (name === "Choice" || name === "Fallback") {
        const skip = taken.at(-1) === true;
        skipped.push(skip);
        if (skip) hidden++;
      } else if (name === "moveFrom") {
        hidden++;
      } else if (hidden === 0) {
        if (name === "t") inText++;
        h.open(name, attrs);
      }
    },
    close: (name) => {
      if (name === "AlternateContent") {
        if (taken.pop() === true) take();
      } else if (name === "Choice" || name === "Fallback") {
        if (skipped.pop() === true) hidden--;
      } else if (name === "moveFrom") {
        hidden = Math.max(0, hidden - 1);
      } else if (hidden === 0) {
        if (name === "t") inText = Math.max(0, inText - 1);
        h.close(name);
      }
    },
    text: (t) => {
      if (hidden > 0 || inText === 0) return;
      if (t.trim() !== "") take();
      h.text(t);
    },
  };
}

/** Most bytes unpacked from a part the document reads without: cell styles, a SmartArt diagram. */
const MAX_EXTRA_PART_BYTES = 4 * 1024 * 1024;

/** What `read` gives, or undefined when its part is damaged or too large: the rest of the document is still read. */
function extra<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (e) {
    if (e instanceof ExtractFailure && e.code !== "timeout") return undefined;
    throw e;
  }
}

/** Writes the SmartArt diagram that a `relIds` element of the part `from` shows, one item per line. */
function pushSmartArt(zip: ZipArchive, from: string, attrs: string, budget: TextBudget): void {
  const lines = extra(() => {
    const path = relationships(zip, relsPathFor(from), dirOf(from), budget).get(attr(attrs, "dm", true) ?? "");
    const xml = path === undefined ? undefined : zip.readText(path, MAX_EXTRA_PART_BYTES);
    return xml === undefined ? [] : smartArtLines(xml, budget);
  });
  for (const line of lines ?? []) budget.push(`${line}\n`);
}

function docx(zip: ZipArchive, budget: TextBudget): number {
  const main = mainPart(zip, budget) ?? "word/document.xml";
  let inCell = 0;
  // `w:tabs` lists tab stops in paragraph properties; only a `w:tab` in a run is a tab.
  let inTabStops = 0;
  walkXml(requiredPart(zip, main), readOnce({
    open: (name, attrs) => {
      if (name === "tc") inCell++;
      else if (name === "tabs") inTabStops++;
      else if (name === "tab" && inTabStops === 0) budget.push("\t");
      else if (name === "br" || name === "cr") budget.push(inCell > 0 ? " " : "\n");
      else if (name === "relIds") pushSmartArt(zip, main, attrs, budget);
    },
    close: (name) => {
      if (name === "tabs") {
        inTabStops = Math.max(0, inTabStops - 1);
      } else if (name === "p") {
        budget.push(inCell > 0 ? " " : "\n");
      } else if (name === "tc") {
        inCell = Math.max(0, inCell - 1);
        budget.push("\t");
      } else if (name === "tr") {
        budget.push("\n");
      }
      if (budget.full) throw new StopWalk();
    },
    text: (t) => budget.push(t),
  }), budget);
  return 1;
}

/**
 * Text accumulated up to a cap: what arrives past it is dropped and recorded
 * on the budget, so one huge value in a part never becomes a huge string.
 */
class CappedText {
  private readonly pieces: string[] = [];
  private size = 0;
  constructor(private readonly cap: number, private readonly budget: TextBudget) {}

  get length(): number {
    return this.size;
  }

  get empty(): boolean {
    return this.size === 0;
  }

  push(t: string): void {
    const room = this.cap - this.size;
    if (t.length > room) this.budget.markTruncated();
    if (room <= 0 || t.length === 0) return;
    const piece = t.length > room ? t.slice(0, room) : t;
    this.pieces.push(piece);
    this.size += piece.length;
  }

  text(): string {
    return this.pieces.join("");
  }
}

/**
 * The workbook's shared strings. Together they hold at most `maxChars`
 * characters: a cell may reference one string thousands of times, so the
 * table is cut before any row is built from it.
 */
function sharedStrings(zip: ZipArchive, workbookDir: string, rels: Map<string, string>, budget: TextBudget): string[] {
  const path = [...rels.values()].find((p) => p.endsWith("sharedStrings.xml")) ?? `${workbookDir}sharedStrings.xml`;
  const xml = part(zip, path);
  const out: string[] = [];
  if (xml === undefined) return out;
  let left = budget.limits.maxChars;
  let current: CappedText | null = null;
  let inText = 0;
  let inPhonetic = 0;
  walkXml(xml, {
    open: (name) => {
      if (name === "si") current = new CappedText(left, budget);
      else if (name === "t") inText++;
      else if (name === "rPh") inPhonetic++;
    },
    close: (name) => {
      if (name === "si" && current) {
        out.push(current.text());
        left -= current.length;
        current = null;
      } else if (name === "t") {
        inText = Math.max(0, inText - 1);
      } else if (name === "rPh") {
        inPhonetic = Math.max(0, inPhonetic - 1);
      }
    },
    text: (t) => {
      if (current && inText > 0 && inPhonetic === 0) current.push(t);
    },
  }, budget);
  return out;
}

/** Zero-based column of an A1 reference ("C7" → 2), or -1. */
function columnOf(ref: string | undefined): number {
  if (!ref) return -1;
  let col = 0;
  let i = 0;
  for (; i < ref.length && i < 4; i++) {
    const c = ref.charCodeAt(i);
    if (c < 65 || c > 90) break;
    col = col * 26 + (c - 64);
  }
  return i === 0 ? -1 : col - 1;
}

/**
 * One row's cells, held to the room the text budget has left when the row
 * starts. Each value is cut to what is left and, once the row is full, later
 * cells are dropped, so a row never grows past the character cap however many
 * cells repeat a long value. A cell costs its length plus one for its tab.
 */
class Row {
  readonly cells: string[] = [];
  private size = 0;
  private readonly room: number;
  constructor(private readonly budget: TextBudget) {
    this.room = budget.remaining;
  }

  get full(): boolean {
    return this.size >= this.room;
  }

  /** Put a value at a zero-based column (-1: next to the last); false once the row is full. */
  place(col: number, value: string): boolean {
    if (col >= this.cells.length && col - this.cells.length <= MAX_COLUMN_GAP) {
      while (this.cells.length < col) {
        if (!this.add("")) break;
      }
    }
    return this.add(value);
  }

  private add(value: string): boolean {
    if (this.full || this.cells.length >= MAX_ROW_CELLS) {
      if (value !== "") this.budget.markTruncated();
      return false;
    }
    const left = this.room - this.size;
    if (value.length > left) this.budget.markTruncated();
    const cut = value.length > left ? value.slice(0, left) : value;
    this.cells.push(cut);
    this.size += cut.length + 1;
    return true;
  }
}

/**
 * Appends one sheet's rows as tab-separated lines; empty rows are skipped.
 * Past the per-sheet row cap it records the cut and ignores further rows.
 */
class RowWriter {
  private rows = 0;
  constructor(private readonly budget: TextBudget) {}

  /** False once the sheet's row cap is reached. */
  write(cells: readonly string[]): boolean {
    let last = cells.length - 1;
    while (last >= 0 && cells[last]!.trim() === "") last--;
    if (last < 0) return true;
    if (this.rows >= this.budget.limits.maxRows) {
      this.budget.markTruncated();
      return false;
    }
    this.rows++;
    this.budget.push(`${cells.slice(0, last + 1).join("\t")}\n`);
    return true;
  }
}

/** The number format of each cell style, by the style index a cell names (`s`). */
function xlsxFormats(zip: ZipArchive, workbookDir: string, rels: Map<string, string>, budget: TextBudget): Array<NumberFormat | undefined> {
  const path = [...rels.values()].find((p) => p.endsWith("styles.xml")) ?? `${workbookDir}styles.xml`;
  const xml = extra(() => zip.readText(path, MAX_EXTRA_PART_BYTES));
  if (xml === undefined) return [];
  const custom = new Map<number, string>();
  const styles: number[] = [];
  let list = "";
  walkXml(xml, {
    open: (name, attrs) => {
      if (name === "numFmts" || name === "cellXfs") {
        list = name;
      } else if (name === "numFmt" && list === "numFmts") {
        const code = attr(attrs, "formatCode");
        if (code !== undefined) custom.set(Number(attr(attrs, "numFmtId")), code);
      } else if (name === "xf" && list === "cellXfs") {
        styles.push(Number(attr(attrs, "numFmtId") ?? 0));
      }
    },
    close: (name) => {
      if (name === list) list = "";
    },
  }, budget);
  return cellFormats(styles, custom);
}

function xlsx(zip: ZipArchive, budget: TextBudget): number {
  const workbook = mainPart(zip, budget) ?? "xl/workbook.xml";
  const dir = dirOf(workbook);
  const rels = relationships(zip, relsPathFor(workbook), dir, budget);
  const strings = sharedStrings(zip, dir, rels, budget);
  const formats = xlsxFormats(zip, dir, rels, budget);
  const sheets: Array<{ name: string; path: string | undefined }> = [];
  let date1904 = false;
  walkXml(requiredPart(zip, workbook), {
    open: (name, attrs) => {
      if (name === "workbookPr") date1904 = /^(?:1|true)$/.test(attr(attrs, "date1904") ?? "");
      if (name !== "sheet") return;
      const id = attr(attrs, "id", true);
      sheets.push({ name: attr(attrs, "name") ?? `Sheet ${sheets.length + 1}`, path: id ? rels.get(id) : undefined });
    },
  }, budget);

  let parts = 0;
  for (const sheet of sheets) {
    if (parts >= budget.limits.maxParts) {
      budget.markTruncated();
      break;
    }
    const xml = sheet.path ? part(zip, sheet.path) : undefined;
    if (xml === undefined) continue;
    parts++;
    budget.push(`## Sheet: ${sheet.name}\n\n`);
    const rows = new RowWriter(budget);
    let row = new Row(budget);
    let cell: { type: string; col: number; style: number; value: CappedText } | null = null;
    let inValue = 0;
    walkXml(xml, {
      open: (name, attrs) => {
        if (name === "row") {
          row = new Row(budget);
        } else if (name === "c") {
          cell = { type: attr(attrs, "t") ?? "n", col: columnOf(attr(attrs, "r")), style: Number(attr(attrs, "s") ?? 0), value: new CappedText(budget.limits.maxChars, budget) };
        } else if (name === "v" || name === "t") {
          inValue++;
        }
      },
      close: (name) => {
        if (name === "v" || name === "t") {
          inValue = Math.max(0, inValue - 1);
        } else if (name === "c" && cell) {
          const raw = cell.value.text();
          const value = cell.type === "s" ? (strings[Number.parseInt(raw, 10)] ?? "")
            : cell.type === "b" ? (raw === "1" ? "TRUE" : "FALSE")
            : cell.type === "n" ? renderNumber(raw, formats[cell.style], date1904) : raw;
          row.place(cell.col, value.replace(/[\t\n\r]+/g, " "));
          cell = null;
        } else if (name === "row") {
          if (!rows.write(row.cells)) throw new StopWalk();
          if (budget.full) throw new StopWalk();
        }
      },
      text: (t) => {
        if (cell && inValue > 0) cell.value.push(t);
      },
    }, budget);
    budget.push("\n");
    if (budget.full) break;
  }
  return parts;
}

function pptx(zip: ZipArchive, budget: TextBudget): number {
  const presentation = mainPart(zip, budget) ?? "ppt/presentation.xml";
  const rels = relationships(zip, relsPathFor(presentation), dirOf(presentation), budget);
  const slides: string[] = [];
  walkXml(requiredPart(zip, presentation), {
    open: (name, attrs) => {
      if (name !== "sldId") return;
      const path = rels.get(attr(attrs, "id", true) ?? "");
      if (path) slides.push(path);
    },
  }, budget);

  let parts = 0;
  for (const path of slides) {
    if (parts >= budget.limits.maxParts) {
      budget.markTruncated();
      break;
    }
    const xml = part(zip, path);
    if (xml === undefined) continue;
    parts++;
    budget.push(`## Slide ${parts}\n\n`);
    walkXml(xml, readOnce({
      open: (name, attrs) => {
        if (name === "br") budget.push("\n");
        else if (name === "relIds") pushSmartArt(zip, path, attrs, budget);
      },
      close: (name) => {
        if (name === "p") budget.push("\n");
        if (budget.full) throw new StopWalk();
      },
      text: (t) => budget.push(t),
    }), budget);
    budget.push("\n");
    if (budget.full) break;
  }
  return parts;
}

/** Elements whose text is not body text: deleted changes, notes, comments. */
const ODF_SKIP = new Set(["tracked-changes", "notes", "annotation", "note-citation"]);

function repeat(attrs: string, name: string, cap: number): number {
  const n = Number.parseInt(attr(attrs, name) ?? "1", 10);
  return Number.isFinite(n) && n > 1 ? Math.min(n, cap) : 1;
}

function odf(zip: ZipArchive, format: OfficeFormat, budget: TextBudget): number {
  const manifest = part(zip, "META-INF/manifest.xml") ?? "";
  if (manifest.includes("encryption-data")) throw new ExtractFailure("encrypted", "the document is password-protected");
  const xml = requiredPart(zip, "content.xml");
  let parts = format === "odt" ? 1 : 0;
  let skip = 0;
  let inParagraph = 0;
  let row = new Row(budget);
  let cell: CappedText | null = null;
  let cellRepeat = 1;
  let rowRepeat = 1;
  let sheetRows: RowWriter | null = null;

  walkXml(xml, {
    open: (name, attrs) => {
      if (ODF_SKIP.has(name)) {
        skip++;
        return;
      }
      if (skip > 0) return;
      if (name === "table") {
        if (format === "ods") {
          if (parts >= budget.limits.maxParts) {
            budget.markTruncated();
            throw new StopWalk();
          }
          parts++;
          budget.push(`${parts > 1 ? "\n" : ""}## Sheet: ${attr(attrs, "name") ?? `Sheet ${parts}`}\n\n`);
        }
        sheetRows = new RowWriter(budget);
      } else if (format === "odp" && name === "page") {
        if (parts >= budget.limits.maxParts) {
          budget.markTruncated();
          throw new StopWalk();
        }
        parts++;
        budget.push(`${parts > 1 ? "\n" : ""}## Slide ${parts}\n\n`);
      } else if (name === "table-row") {
        row = new Row(budget);
        rowRepeat = repeat(attrs, "number-rows-repeated", budget.limits.maxRows);
      } else if (name === "table-cell" || name === "covered-table-cell") {
        cell = new CappedText(budget.limits.maxChars, budget);
        cellRepeat = repeat(attrs, "number-columns-repeated", MAX_COLUMN_GAP);
      } else if (name === "p" || name === "h") {
        inParagraph++;
        if (cell && !cell.empty) cell.push(" ");
      } else if (name === "s") {
        const spaces = repeat(attrs, "c", 64);
        if (cell) cell.push(" ".repeat(spaces));
        else if (inParagraph > 0) budget.push(" ".repeat(spaces));
      } else if (name === "tab") {
        if (cell) cell.push(" ");
        else if (inParagraph > 0) budget.push("\t");
      } else if (name === "line-break") {
        if (cell) cell.push(" ");
        else if (inParagraph > 0) budget.push("\n");
      }
    },
    close: (name) => {
      if (ODF_SKIP.has(name)) {
        skip = Math.max(0, skip - 1);
        return;
      }
      if (skip > 0) return;
      if ((name === "table-cell" || name === "covered-table-cell") && cell) {
        const value = cell.text().trim();
        // Repeats stop as soon as the row is full, so a long value repeated
        // across columns costs at most the budget's remaining room.
        for (let k = 0; k < cellRepeat; k++) {
          if (!row.place(-1, value)) break;
        }
        cell = null;
      } else if (name === "table-row" && sheetRows) {
        const hasValue = row.cells.some((c) => c !== "");
        for (let k = 0; k < (hasValue ? rowRepeat : 1); k++) {
          if (!sheetRows.write(row.cells) || budget.full) break;
        }
      } else if (name === "p" || name === "h") {
        inParagraph = Math.max(0, inParagraph - 1);
        if (!cell) budget.push("\n");
      }
      if (budget.full) throw new StopWalk();
    },
    text: (t) => {
      if (skip > 0 || inParagraph === 0) return;
      if (cell) cell.push(t);
      else budget.push(t);
    },
  }, budget);
  return parts;
}
