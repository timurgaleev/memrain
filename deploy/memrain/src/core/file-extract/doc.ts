/**
 * Text out of a Word 97-2003 document (.doc, MS-DOC): the File Information
 * Block at the head of the WordDocument stream names the table stream and
 * the piece table in it; each piece is a run of the main text, stored as
 * UTF-16 or as 8-bit Windows-1252. Only the main body is read, as for .docx:
 * no headers, footers, footnotes, comments or text boxes. Field codes are
 * dropped and their results kept. A table cell ends in 0x07 and becomes a tab;
 * two in a row (the last cell's mark, then the row's) end the row, so an empty
 * last cell reads as the end of its row.
 */
import { ExtractFailure, type TextBudget } from "./budget.ts";
import type { CompoundFile } from "./cfb.ts";

const WORD_IDENT = 0xA5EC;
/** Word 97's nFib; Word 6 and Word 95 files carry a lower one and a different layout. */
const NFIB_WORD97 = 0x00C1;
const F_ENCRYPTED = 0x0100;
const F_WHICH_TABLE = 0x0200;
/** Index of fcClx/lcbClx in FibRgFcLcb97. */
const CLX_INDEX = 33;
/** Index of ccpText in FibRgLw97. */
const CCP_TEXT_INDEX = 3;
/** Pieces read at most; a heavily edited document holds a few thousand. */
const MAX_PIECES = 100_000;
/** The longest formatting run the format allows (cbGrpprl). */
const MAX_PRC_BYTES = 0x3FA2;
/** Fields nested at most; Word itself stops far below this. */
const MAX_FIELD_DEPTH = 256;

const FIELD_BEGIN = 0x13;
const FIELD_SEPARATOR = 0x14;
const FIELD_END = 0x15;
const CELL_MARK = 0x07;

function corrupt(why: string): ExtractFailure {
  return new ExtractFailure("corrupt", `the Word document is damaged (${why})`);
}

interface Piece {
  cpStart: number;
  cpEnd: number;
  /** Byte offset of the piece's text in the WordDocument stream. */
  offset: number;
  compressed: boolean;
}

export function extractDoc(cfb: CompoundFile, budget: TextBudget): number {
  const word = cfb.read("WordDocument");
  if (!word || word.length < 32) throw corrupt("no WordDocument stream");
  const view = new DataView(word.buffer, word.byteOffset, word.byteLength);
  if (view.getUint16(0, true) !== WORD_IDENT) throw corrupt("no Word header");
  const flags = view.getUint16(0x0A, true);
  if (flags & F_ENCRYPTED) throw new ExtractFailure("encrypted", "the Word document is password-protected");
  if (view.getUint16(2, true) < NFIB_WORD97) throw new ExtractFailure("unsupported", "Word 6 and Word 95 documents are not read");

  const { ccpText, fcClx, lcbClx } = readFib(view);
  const table = cfb.read(flags & F_WHICH_TABLE ? "1Table" : "0Table");
  if (!table) throw corrupt("no table stream");
  if (fcClx + lcbClx > table.length || lcbClx === 0) throw corrupt("the piece table lies outside the table stream");
  const pieces = readPieces(table.subarray(fcClx, fcClx + lcbClx));

  const text = new TextWriter(budget);
  for (const piece of pieces) {
    budget.checkTime();
    if (piece.cpStart >= ccpText) break;
    const chars = Math.min(piece.cpEnd, ccpText) - piece.cpStart;
    const bytes = piece.compressed ? chars : chars * 2;
    if (piece.offset + bytes > word.length) throw corrupt("a piece lies past the end of the document");
    const raw = word.subarray(piece.offset, piece.offset + bytes);
    text.write(piece.compressed ? new TextDecoder("windows-1252").decode(raw) : new TextDecoder("utf-16le").decode(raw));
    if (budget.full) break;
  }
  return 1;
}

function readFib(view: DataView): { ccpText: number; fcClx: number; lcbClx: number } {
  try {
    let at = 32;
    const csw = view.getUint16(at, true);
    at += 2 + csw * 2;
    const cslw = view.getUint16(at, true);
    at += 2;
    if (cslw <= CCP_TEXT_INDEX) throw corrupt("a short FIB");
    const ccpText = view.getInt32(at + CCP_TEXT_INDEX * 4, true);
    at += cslw * 4;
    const cbRgFcLcb = view.getUint16(at, true);
    at += 2;
    if (cbRgFcLcb <= CLX_INDEX) throw corrupt("a short FIB");
    const fcClx = view.getUint32(at + CLX_INDEX * 8, true);
    const lcbClx = view.getUint32(at + CLX_INDEX * 8 + 4, true);
    if (ccpText < 0) throw corrupt("a negative text length");
    return { ccpText, fcClx, lcbClx };
  } catch (e) {
    if (e instanceof ExtractFailure) throw e;
    throw corrupt("the FIB runs past the end of the stream");
  }
}

/** The pieces of the Clx: formatting runs (Prc) first, then one piece table (Pcdt). */
function readPieces(clx: Uint8Array): Piece[] {
  const view = new DataView(clx.buffer, clx.byteOffset, clx.byteLength);
  let at = 0;
  // Each run moves `at` forward by at least its 3-byte header, so the walk ends within the Clx.
  while (at < clx.length && clx[at] === 0x01) {
    if (at + 3 > clx.length) throw corrupt("a formatting run past the piece table");
    const size = view.getUint16(at + 1, true);
    if (size > MAX_PRC_BYTES) throw corrupt("a formatting run with an impossible length");
    at += 3 + size;
  }
  if (clx[at] !== 0x02 || at + 5 > clx.length) throw corrupt("no piece table");
  const lcb = view.getUint32(at + 1, true);
  at += 5;
  if (at + lcb > clx.length || lcb < 4) throw corrupt("the piece table runs past its end");
  const count = Math.floor((lcb - 4) / 12);
  if (count > MAX_PIECES) throw new ExtractFailure("oversize", `the document has more than ${MAX_PIECES} text pieces`);
  const pcds = at + (count + 1) * 4;
  const pieces: Piece[] = [];
  for (let i = 0; i < count; i++) {
    const cpStart = view.getUint32(at + i * 4, true);
    const cpEnd = view.getUint32(at + (i + 1) * 4, true);
    const fc = view.getUint32(pcds + i * 8 + 2, true);
    const compressed = (fc & 0x40000000) !== 0;
    const raw = fc & 0x3FFFFFFF;
    if (cpEnd < cpStart) throw corrupt("pieces out of order");
    pieces.push({ cpStart, cpEnd, offset: compressed ? raw / 2 : raw, compressed });
  }
  return pieces;
}

/**
 * Turns Word's special characters into text as pieces arrive: paragraph and
 * line ends into newlines, cell marks into tabs and row ends, field codes
 * dropped (fields nest; only the text after a field's separator is kept).
 */
class TextWriter {
  /** One entry per open field: true once its separator has passed. */
  private readonly fields: boolean[] = [];
  private lastWasCell = false;

  constructor(private readonly budget: TextBudget) {}

  write(chunk: string): void {
    let out = "";
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk.charCodeAt(i);
      const cell = c === CELL_MARK;
      if (c === FIELD_BEGIN) {
        if (this.fields.length >= MAX_FIELD_DEPTH) throw corrupt("fields nest too deep");
        this.fields.push(false);
      } else if (c === FIELD_SEPARATOR) {
        if (this.fields.length > 0) this.fields[this.fields.length - 1] = true;
      } else if (c === FIELD_END) {
        this.fields.pop();
      } else if (this.fields.length > 0 && !this.fields[this.fields.length - 1]) {
        // Inside a field code.
      } else if (cell) {
        out += this.lastWasCell ? "\n" : "\t";
      } else if (c === 0x0D || c === 0x0B || c === 0x0C) {
        out += "\n";
      } else if (c === 0x1E) {
        out += "-";
      } else if (c >= 0x20) {
        out += chunk[i];
      }
      this.lastWasCell = cell && !this.lastWasCell;
    }
    this.budget.push(out);
  }
}
