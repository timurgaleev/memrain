/**
 * Text out of a PowerPoint 97-2003 presentation (.ppt, MS-PPT). The Current
 * User stream points at the last edit; the chain of edits gives the persist
 * directory, which maps the ids the document uses to stream offsets. The
 * document's slide list names the slides in order, carrying the text of
 * their placeholders (title, body); free text boxes sit in each slide's own
 * drawing. Slides are headed `## Slide <n>`. Masters and speaker notes are
 * not read, as for .pptx. An older save of a slide can stay in the stream;
 * only the version the persist directory points at is read.
 */
import { ExtractFailure, type TextBudget } from "./budget.ts";
import type { CompoundFile } from "./cfb.ts";

const DOCUMENT_CONTAINER = 0x03E8;
const SLIDE_CONTAINER = 0x03EE;
const SLIDE_PERSIST_ATOM = 0x03F3;
const SLIDE_LIST_WITH_TEXT = 0x0FF0;
const TEXT_CHARS_ATOM = 0x0FA0;
const TEXT_BYTES_ATOM = 0x0FA8;
const USER_EDIT_ATOM = 0x0FF5;
const PERSIST_DIRECTORY_ATOM = 0x1772;
const CURRENT_USER_ATOM = 0x0FF6;

const HEADER_TOKEN_PLAIN = 0xE391C05F;
const HEADER_TOKEN_ENCRYPTED = 0xF3D1C4DF;
/** Edits followed at most back through the save history. */
const MAX_EDITS = 10_000;
/** How deep records nest inside one slide before the rest is skipped. */
const MAX_DEPTH = 32;
/** Record headers and persist entries read at most for one file, so no crafted layout makes the walk unbounded. */
const MAX_STEPS = 10_000_000;

function corrupt(why: string): ExtractFailure {
  return new ExtractFailure("corrupt", `the PowerPoint presentation is damaged (${why})`);
}

interface RecordHeader {
  instance: number;
  type: number;
  container: boolean;
  /** Offset of the record's body. */
  body: number;
  /** Offset just past the record. */
  end: number;
}

/**
 * One stream's records. Every header read and persist entry counts as a step;
 * past MAX_STEPS the file is refused, and the deadline is checked as it goes.
 */
class Records {
  readonly view: DataView;
  private steps = 0;

  constructor(readonly stream: Uint8Array, private readonly budget: TextBudget) {
    this.view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
  }

  step(n = 1): void {
    const before = this.steps;
    this.steps += n;
    if (this.steps > MAX_STEPS) throw new ExtractFailure("oversize", `the presentation needs more than ${MAX_STEPS} record reads`);
    if (before >>> 12 !== this.steps >>> 12) this.budget.checkTime();
  }

  /** The record at `at`; its end always lies past `at`, so a walk from record to record advances. */
  header(at: number): RecordHeader {
    this.step();
    if (at < 0 || at + 8 > this.stream.length) throw corrupt("a record lies past the end of the stream");
    const verInstance = this.view.getUint16(at, true);
    const length = this.view.getUint32(at + 4, true);
    const end = at + 8 + length;
    if (end > this.stream.length) throw corrupt("a record runs past the end of the stream");
    return { instance: verInstance >> 4, type: this.view.getUint16(at + 2, true), container: (verInstance & 0x0F) === 0x0F, body: at + 8, end };
  }
}

export function extractPpt(cfb: CompoundFile, budget: TextBudget): number {
  const current = cfb.read("Current User");
  const stream = cfb.read("PowerPoint Document");
  if (!current || !stream) throw corrupt("no Current User or PowerPoint Document stream");
  const cur = new Records(current, budget);
  const currentView = cur.view;
  const user = cur.header(0);
  if (user.type !== CURRENT_USER_ATOM || user.end - user.body < 12) throw corrupt("no current user record");
  const token = currentView.getUint32(user.body + 4, true);
  if (token === HEADER_TOKEN_ENCRYPTED) throw new ExtractFailure("encrypted", "the PowerPoint presentation is password-protected");
  if (token !== HEADER_TOKEN_PLAIN) throw corrupt("an unknown header token");

  const r = new Records(stream, budget);
  const { persist, documentRef } = persistDirectory(r, currentView.getUint32(user.body + 8, true));
  const documentAt = persist.get(documentRef);
  if (documentAt === undefined) throw corrupt("the document is missing from the persist directory");
  const document = r.header(documentAt);
  if (document.type !== DOCUMENT_CONTAINER) throw corrupt("the persist directory points at no document");

  const slides = slideList(r, document);
  let parts = 0;
  for (const slide of slides) {
    if (parts >= budget.limits.maxParts) {
      budget.markTruncated();
      break;
    }
    parts++;
    const texts = [...slide.texts];
    const at = persist.get(slide.persistRef);
    if (at !== undefined) {
      const container = r.header(at);
      if (container.type === SLIDE_CONTAINER) collectText(r, container, texts, 0);
    }
    // A writer may copy placeholder text into the drawing as well; each text is kept once per slide.
    const unique = [...new Set(texts.map((t) => t.trim()).filter((t) => t !== ""))];
    budget.push(`${parts > 1 ? "\n" : ""}## Slide ${parts}\n\n${unique.join("\n")}\n`);
    if (budget.full) break;
  }
  return parts;
}

/**
 * Persist id → stream offset, gathered from the newest edit back to the
 * first; a newer edit's entry wins. Also the persist id of the document.
 */
function persistDirectory(r: Records, start: number): { persist: Map<number, number>; documentRef: number } {
  const view = r.view;
  const persist = new Map<number, number>();
  const visited = new Set<number>();
  const directories = new Set<number>();
  let documentRef: number | null = null;
  let at = start;
  for (let edits = 0; ; edits++) {
    if (edits >= MAX_EDITS || visited.has(at)) throw corrupt("the edit history loops");
    visited.add(at);
    const edit = r.header(at);
    if (edit.type !== USER_EDIT_ATOM || edit.end - edit.body < 20) throw corrupt("no edit record where one should be");
    const lastEdit = view.getUint32(edit.body + 8, true);
    const directoryAt = view.getUint32(edit.body + 12, true);
    documentRef ??= view.getUint32(edit.body + 16, true);

    const directory = r.header(directoryAt);
    if (directory.type !== PERSIST_DIRECTORY_ATOM) throw corrupt("no persist directory where one should be");
    // Two edits never share a directory; reading one twice would only add work.
    if (directories.has(directoryAt)) throw corrupt("two edits share a persist directory");
    directories.add(directoryAt);
    let p = directory.body;
    while (p + 4 <= directory.end) {
      const entry = view.getUint32(p, true);
      const first = entry & 0xFFFFF;
      const count = entry >>> 20;
      p += 4;
      if (p + count * 4 > directory.end) throw corrupt("a persist directory entry runs past its record");
      r.step(count);
      for (let i = 0; i < count; i++) {
        if (!persist.has(first + i)) persist.set(first + i, view.getUint32(p + i * 4, true));
      }
      p += count * 4;
    }
    if (lastEdit === 0) break;
    at = lastEdit;
  }
  return { persist, documentRef };
}

interface SlideEntry {
  persistRef: number;
  texts: string[];
}

/** The slides of the document's slide list (instance 0), in order, each with the placeholder text listed under it. */
function slideList(r: Records, document: RecordHeader): SlideEntry[] {
  const slides: SlideEntry[] = [];
  for (let at = document.body; at < document.end;) {
    const rec = r.header(at);
    if (rec.type === SLIDE_LIST_WITH_TEXT && rec.instance === 0) {
      for (let p = rec.body; p < rec.end;) {
        const child = r.header(p);
        if (child.end > rec.end) throw corrupt("a record runs past its slide list");
        if (child.type === SLIDE_PERSIST_ATOM && child.end - child.body >= 4) {
          slides.push({ persistRef: r.view.getUint32(child.body, true), texts: [] });
        } else if (slides.length > 0) {
          const text = textOf(r.stream, child);
          if (text !== null) slides[slides.length - 1]!.texts.push(text);
        }
        p = child.end;
      }
    }
    at = rec.end;
  }
  return slides;
}

/** The text of a text atom, line breaks as `\n`; null for any other record. */
function textOf(stream: Uint8Array, rec: RecordHeader): string | null {
  let text: string;
  if (rec.type === TEXT_CHARS_ATOM) text = new TextDecoder("utf-16le").decode(stream.subarray(rec.body, rec.end));
  else if (rec.type === TEXT_BYTES_ATOM) text = new TextDecoder("windows-1252").decode(stream.subarray(rec.body, rec.end));
  else return null;
  return text.replace(/[\r\v]/g, "\n");
}

/** Every text atom inside a container, depth first. */
function collectText(r: Records, container: RecordHeader, out: string[], depth: number): void {
  if (depth > MAX_DEPTH) return;
  for (let at = container.body; at < container.end;) {
    const rec = r.header(at);
    if (rec.end > container.end) throw corrupt("a record runs past its container");
    if (rec.container) collectText(r, rec, out, depth + 1);
    else {
      const text = textOf(r.stream, rec);
      if (text !== null) out.push(text);
    }
    at = rec.end;
  }
}
