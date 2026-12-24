/**
 * Shared state for one extraction: the limits, the deadline, and the text
 * collected so far. Every extractor writes through `push`, which stops at the
 * character cap, and calls `checkTime` from its loops, which stops at the
 * deadline. A failure is an `ExtractFailure`; `extractText` turns it into a
 * `{ ok: false }` result, so nothing here escapes to a caller.
 */

export type ExtractFailureCode = "unsupported" | "oversize" | "encrypted" | "corrupt" | "timeout" | "empty" | "cut_short";

export class ExtractFailure extends Error {
  constructor(readonly code: ExtractFailureCode, message: string) {
    super(message);
    this.name = "ExtractFailure";
  }
}

export interface ExtractLimits {
  /** Largest input file, in bytes. */
  maxBytes: number;
  /** Longest extracted text, in UTF-16 code units; the rest is cut. */
  maxChars: number;
  /** Most pages, sheets or slides read; the rest are skipped. */
  maxParts: number;
  /** Most rows read from one sheet or CSV file. */
  maxRows: number;
  /** Wall-clock budget for one file, in milliseconds. */
  timeoutMs: number;
  /** Resident memory the extraction process may reach, in MiB, before it is killed. */
  maxMemoryMb: number;
}

/** Largest single part of an Office/ODF archive that is unpacked. */
export const MAX_ARCHIVE_PART_BYTES = 32 * 1024 * 1024;
/** Most bytes unpacked from one archive, across all of its parts. */
export const MAX_ARCHIVE_TOTAL_BYTES = 64 * 1024 * 1024;

export class TextBudget {
  private readonly chunks: string[] = [];
  private length = 0;
  private cut = false;
  private skipped = false;
  readonly deadline: number;

  constructor(readonly limits: ExtractLimits, now = Date.now()) {
    this.deadline = now + limits.timeoutMs;
  }

  checkTime(): void {
    if (Date.now() > this.deadline) {
      throw new ExtractFailure("timeout", `extraction ran past ${this.limits.timeoutMs} ms`);
    }
  }

  /** Append text; once the character cap is reached the rest is dropped. */
  push(s: string): void {
    if (this.cut || s.length === 0) return;
    const room = this.limits.maxChars - this.length;
    if (s.length > room) {
      this.chunks.push(s.slice(0, room));
      this.length += room;
      this.cut = true;
      return;
    }
    this.chunks.push(s);
    this.length += s.length;
  }

  /** Record that something was left out (a part, a row) without cutting text. */
  markTruncated(): void {
    this.skipped = true;
  }

  get full(): boolean {
    return this.length >= this.limits.maxChars;
  }

  /** Characters still allowed before the cap. */
  get remaining(): number {
    return Math.max(0, this.limits.maxChars - this.length);
  }

  get truncated(): boolean {
    return this.cut || this.skipped;
  }

  text(): string {
    return this.chunks.join("");
  }
}

/** Thrown inside a walker callback to stop walking early; never escapes `walkXml`. */
export class StopWalk extends Error {}
