/**
 * Text out of an Excel 97-2003 workbook (.xls, BIFF8 in the Workbook
 * stream). The workbook globals give the sheet list and the shared string
 * table; each worksheet's cell records give its values. Sheets are headed
 * `## Sheet: <name>` and rows are tab-separated lines, as for .xlsx: strings,
 * booleans and formula results are read as stored, a number as its format shows
 * it when that is a date, a time or a percentage, and empty rows are skipped. Charts and macro sheets are left
 * out. Excel 5/95 workbooks (a Book stream) are refused as unsupported.
 */
import { ExtractFailure, type TextBudget } from "./budget.ts";
import type { CompoundFile } from "./cfb.ts";
import { cellFormats, type NumberFormat, renderNumber } from "./number-format.ts";

const BOF = 0x0809;
const EOF = 0x000A;
const FILEPASS = 0x002F;
const BOUNDSHEET = 0x0085;
const SST = 0x00FC;
const CONTINUE = 0x003C;
const LABELSST = 0x00FD;
const LABEL = 0x0204;
const NUMBER = 0x0203;
const RK = 0x027E;
const MULRK = 0x00BD;
const FORMULA = 0x0006;
const STRING = 0x0207;
const BOOLERR = 0x0205;
const DATEMODE = 0x0022;
const FORMAT = 0x041E;
const XF = 0x00E0;

const BIFF8 = 0x0600;
const SHEET_WORKSHEET = 0;
/** Excel 97-2003 has 256 columns; a cell past them is ignored. */
const MAX_COLUMNS = 256;
/** Records read at most across the workbook. */
const MAX_RECORDS = 5_000_000;

function corrupt(why: string): ExtractFailure {
  return new ExtractFailure("corrupt", `the Excel workbook is damaged (${why})`);
}

interface BiffRecord {
  type: number;
  data: Uint8Array;
  /** Offset of the record after this one. */
  next: number;
}

class Records {
  private count = 0;
  constructor(private readonly stream: Uint8Array, private readonly budget: TextBudget) {}

  at(offset: number): BiffRecord | null {
    if (offset + 4 > this.stream.length) return null;
    if (++this.count > MAX_RECORDS) throw new ExtractFailure("oversize", `the workbook has more than ${MAX_RECORDS} records`);
    if (this.count % 4096 === 0) this.budget.checkTime();
    const type = this.stream[offset]! | (this.stream[offset + 1]! << 8);
    const length = this.stream[offset + 2]! | (this.stream[offset + 3]! << 8);
    const end = offset + 4 + length;
    if (end > this.stream.length) throw corrupt("a record runs past the end of the stream");
    return { type, data: this.stream.subarray(offset + 4, end), next: end };
  }
}

function u16(b: Uint8Array, at: number): number {
  if (at + 2 > b.length) throw corrupt("a short record");
  return b[at]! | (b[at + 1]! << 8);
}

function u32(b: Uint8Array, at: number): number {
  return (u16(b, at) | (u16(b, at + 2) << 16)) >>> 0;
}

function f64(b: Uint8Array, at: number): number {
  if (at + 8 > b.length) throw corrupt("a short record");
  return new DataView(b.buffer, b.byteOffset + at, 8).getFloat64(0, true);
}

/** An RK value: a 30-bit integer or the high 30 bits of a double, optionally divided by 100. */
function rk(v: number): number {
  let n: number;
  if (v & 0x02) {
    n = v >> 2;
  } else {
    const buf = new DataView(new ArrayBuffer(8));
    buf.setUint32(4, v & 0xFFFFFFFC, true);
    n = buf.getFloat64(0, true);
  }
  return v & 0x01 ? n / 100 : n;
}

function decodeChars(bytes: Uint8Array, wide: boolean): string {
  return new TextDecoder(wide ? "utf-16le" : "windows-1252").decode(bytes);
}

/**
 * Reads across a record and the CONTINUE records after it, as the shared
 * string table needs: a string's characters may break at a record boundary,
 * where a new flags byte says whether the rest is 8- or 16-bit.
 */
class SegmentReader {
  private seg = 0;
  private pos = 0;
  constructor(private readonly segments: readonly Uint8Array[]) {}

  private current(): Uint8Array | undefined {
    while (this.seg < this.segments.length && this.pos >= this.segments[this.seg]!.length) {
      this.seg++;
      this.pos = 0;
    }
    return this.segments[this.seg];
  }

  byte(): number {
    const s = this.current();
    if (!s) throw corrupt("the shared string table runs past its records");
    return s[this.pos++]!;
  }

  u16(): number {
    return this.byte() | (this.byte() << 8);
  }

  u32(): number {
    return (this.u16() | (this.u16() << 16)) >>> 0;
  }

  skip(n: number): void {
    let left = n;
    while (left > 0) {
      const s = this.current();
      if (!s) throw corrupt("the shared string table runs past its records");
      const take = Math.min(left, s.length - this.pos);
      this.pos += take;
      left -= take;
    }
  }

  /** `count` characters, 16-bit when `wide`; a record boundary inside them carries a fresh flags byte. */
  chars(count: number, wide: boolean, keep: number): string {
    let out = "";
    let left = count;
    let isWide = wide;
    while (left > 0) {
      const s = this.current();
      if (!s) throw corrupt("the shared string table runs past its records");
      const width = isWide ? 2 : 1;
      const n = Math.min(left, Math.floor((s.length - this.pos) / width));
      if (n === 0) throw corrupt("a string breaks inside a character");
      if (out.length < keep) out += decodeChars(s.subarray(this.pos, this.pos + n * width), isWide).slice(0, keep - out.length);
      this.pos += n * width;
      left -= n;
      if (left > 0) {
        // The next record starts with the flags of the characters that remain.
        this.seg++;
        this.pos = 0;
        if (!this.current()) throw corrupt("the shared string table runs past its records");
        isWide = (this.byte() & 0x01) !== 0;
      }
    }
    return out;
  }
}

/** The shared strings, each kept to the characters the budget still has room for. */
function sharedStrings(segments: Uint8Array[], budget: TextBudget): string[] {
  const r = new SegmentReader(segments);
  r.u32();
  // Every string takes at least 3 bytes, so a count past that is a lie the table cannot hold.
  const unique = Math.min(r.u32(), Math.floor(segments.reduce((n, s) => n + s.length, 0) / 3));
  const out: string[] = [];
  let held = 0;
  for (let i = 0; i < unique; i++) {
    if (i % 4096 === 0) budget.checkTime();
    const cch = r.u16();
    const flags = r.byte();
    const runs = flags & 0x08 ? r.u16() : 0;
    const ext = flags & 0x04 ? r.u32() : 0;
    const s = r.chars(cch, (flags & 0x01) !== 0, Math.max(0, budget.limits.maxChars - held));
    held += s.length;
    r.skip(runs * 4 + ext);
    out.push(s);
  }
  return out;
}

/** `count` characters at `start`, which must lie wholly inside the record. */
function recordChars(data: Uint8Array, start: number, count: number, wide: boolean): string {
  const end = start + count * (wide ? 2 : 1);
  if (end > data.length) throw corrupt("a string runs past its record");
  return decodeChars(data.subarray(start, end), wide);
}

/** An XLUnicodeString inside one record: a 16-bit count, flags, then characters. */
function unicodeString(data: Uint8Array, at: number): string {
  if (at + 3 > data.length) throw corrupt("a short string header");
  return recordChars(data, at + 3, u16(data, at), (data[at + 2]! & 0x01) !== 0);
}

/** A ShortXLUnicodeString: an 8-bit count, flags, then characters. */
function shortString(data: Uint8Array, at: number): string {
  if (at + 2 > data.length) throw corrupt("a short string header");
  return recordChars(data, at + 2, data[at]!, (data[at + 1]! & 0x01) !== 0);
}

function numberText(n: number): string {
  return Number.isFinite(n) ? String(n) : "";
}

/** How the workbook shows its numbers: the format of each cell style, and the day it counts from. */
interface Formats {
  byStyle: Array<NumberFormat | undefined>;
  date1904: boolean;
}

interface Sheet {
  name: string;
  offset: number;
}

export function extractXls(cfb: CompoundFile, budget: TextBudget): number {
  const stream = cfb.read("Workbook");
  if (!stream) {
    if (cfb.has("Book")) throw new ExtractFailure("unsupported", "Excel 5 and Excel 95 workbooks are not read");
    throw corrupt("no Workbook stream");
  }
  const records = new Records(stream, budget);
  const bof = records.at(0);
  if (bof?.type !== BOF || u16(bof.data, 0) !== BIFF8) throw new ExtractFailure("unsupported", "only Excel 97-2003 (BIFF8) workbooks are read");

  const sheets: Sheet[] = [];
  let strings: string[] = [];
  const custom = new Map<number, string>();
  const styles: number[] = [];
  let date1904 = false;
  for (let rec = records.at(bof.next); rec !== null && rec.type !== EOF; rec = records.at(rec.next)) {
    if (rec.type === FILEPASS) throw new ExtractFailure("encrypted", "the Excel workbook is password-protected");
    if (rec.type === BOUNDSHEET) {
      if (rec.data[5] === SHEET_WORKSHEET) sheets.push({ offset: u32(rec.data, 0), name: shortString(rec.data, 6) });
    } else if (rec.type === DATEMODE) {
      date1904 = rec.data[0] === 1;
    } else if (rec.type === FORMAT) {
      custom.set(u16(rec.data, 0), unicodeString(rec.data, 2));
    } else if (rec.type === XF) {
      styles.push(u16(rec.data, 2));
    } else if (rec.type === SST) {
      const segments = [rec.data];
      let next = records.at(rec.next);
      while (next?.type === CONTINUE) {
        segments.push(next.data);
        rec = next;
        next = records.at(rec.next);
      }
      strings = sharedStrings(segments, budget);
    }
  }

  const formats: Formats = { byStyle: cellFormats(styles, custom), date1904 };
  let parts = 0;
  for (const sheet of sheets) {
    if (parts >= budget.limits.maxParts) {
      budget.markTruncated();
      break;
    }
    parts++;
    budget.push(`## Sheet: ${sheet.name}\n\n`);
    readSheet(records, sheet.offset, strings, formats, budget);
    budget.push("\n");
    if (budget.full) break;
  }
  return parts;
}

function readSheet(records: Records, offset: number, strings: readonly string[], formats: Formats, budget: TextBudget): void {
  const shown = (n: number, style: number) => renderNumber(numberText(n), formats.byStyle[style], formats.date1904);
  const first = records.at(offset);
  if (first?.type !== BOF) throw corrupt("a sheet does not start where the workbook says");
  let row = -1;
  let cells: string[] = [];
  /** Characters the row holds so far; a cell is cut to what the budget still has room for. */
  let rowSize = 0;
  let written = 0;
  /** A formula whose string result follows in a STRING record. */
  let pending: { row: number; col: number } | null = null;

  /** Writes the row read so far; false once the sheet's row cap or the character cap is reached. */
  const emit = (): boolean => {
    const line = Array.from(cells, (v) => v ?? "");
    cells = [];
    rowSize = 0;
    let last = line.length - 1;
    while (last >= 0 && line[last]!.trim() === "") last--;
    if (last < 0) return true;
    if (written >= budget.limits.maxRows) {
      budget.markTruncated();
      return false;
    }
    written++;
    budget.push(`${line.slice(0, last + 1).join("\t")}\n`);
    return !budget.full;
  };
  const place = (r: number, c: number, value: string) => {
    if (c >= MAX_COLUMNS) return;
    if (r !== row) {
      if (row >= 0 && !emit()) throw new StopSheet();
      row = r;
    }
    const room = Math.max(0, budget.remaining - rowSize);
    const clean = value.replace(/[\t\n\r]+/g, " ");
    cells[c] = clean.length > room ? clean.slice(0, room) : clean;
    rowSize += cells[c]!.length + 1;
  };

  try {
    for (let rec = records.at(first.next); rec !== null && rec.type !== EOF; rec = records.at(rec.next)) {
      const d = rec.data;
      switch (rec.type) {
        case LABELSST:
          place(u16(d, 0), u16(d, 2), strings[u32(d, 6)] ?? "");
          break;
        case LABEL:
          place(u16(d, 0), u16(d, 2), unicodeString(d, 6));
          break;
        case NUMBER:
          place(u16(d, 0), u16(d, 2), shown(f64(d, 6), u16(d, 4)));
          break;
        case RK:
          place(u16(d, 0), u16(d, 2), shown(rk(u32(d, 6)), u16(d, 4)));
          break;
        case MULRK: {
          const r = u16(d, 0);
          const colFirst = u16(d, 2);
          const count = Math.floor((d.length - 6) / 6);
          for (let i = 0; i < count; i++) place(r, colFirst + i, shown(rk(u32(d, 4 + i * 6 + 2)), u16(d, 4 + i * 6)));
          break;
        }
        case BOOLERR:
          if (d[7] === 0) place(u16(d, 0), u16(d, 2), d[6] ? "TRUE" : "FALSE");
          break;
        case FORMULA: {
          const r = u16(d, 0);
          const c = u16(d, 2);
          if (u16(d, 12) !== 0xFFFF) place(r, c, shown(f64(d, 6), u16(d, 4)));
          else if (d[6] === 0) pending = { row: r, col: c };
          else if (d[6] === 1) place(r, c, d[8] ? "TRUE" : "FALSE");
          break;
        }
        case STRING:
          if (pending) place(pending.row, pending.col, unicodeString(d, 0));
          pending = null;
          break;
      }
    }
    if (row >= 0) emit();
  } catch (e) {
    if (!(e instanceof StopSheet)) throw e;
  }
}

/** Thrown inside a sheet to stop reading it at the row cap. */
class StopSheet extends Error {}
