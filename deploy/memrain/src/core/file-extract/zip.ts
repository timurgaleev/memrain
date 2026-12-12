/**
 * A read-only ZIP reader for Office and ODF packages. It reads the central
 * directory, then unpacks single entries on demand through node:zlib with
 * `maxOutputLength`, so a deflate bomb stops at the cap instead of filling
 * memory. The archive as a whole also has an unpacked-bytes budget, and entries
 * whose data overlap (one compressed stream named by many entries, the trick
 * behind non-recursive zip bombs) are refused when the archive is opened.
 * ZIP64, multi-disk and encrypted entries are refused; Office files of a size
 * this module accepts never need them.
 */
import { inflateRawSync } from "node:zlib";
import { ExtractFailure, MAX_ARCHIVE_TOTAL_BYTES } from "./budget.ts";

const EOCD_SIG = 0x06054B50;
const CDH_SIG = 0x02014B50;
const LFH_SIG = 0x04034B50;
const EOCD_MIN = 22;
const EOCD_SEARCH = EOCD_MIN + 0xFFFF;
const MAX_ENTRIES = 20_000;

interface ZipEntry {
  readonly flags: number;
  readonly method: number;
  readonly compressedSize: number;
  readonly size: number;
  /** Where the entry's compressed data starts, past its local header. */
  readonly dataStart: number;
}

function corrupt(why: string): ExtractFailure {
  return new ExtractFailure("corrupt", `the archive is damaged (${why})`);
}

export function isZip(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4B && bytes[2] === 0x03 && bytes[3] === 0x04;
}

export class ZipArchive {
  private unpacked = 0;

  private constructor(
    private readonly bytes: Uint8Array,
    private readonly entries: ReadonlyMap<string, ZipEntry>,
    private readonly maxTotalBytes: number,
  ) {}

  /** `maxTotalBytes` bounds what all reads from this archive may unpack together. */
  static open(bytes: Uint8Array, maxTotalBytes: number = MAX_ARCHIVE_TOTAL_BYTES): ZipArchive {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const eocd = findEocd(bytes, view);
    if (eocd < 0) throw corrupt("no end-of-archive record");
    const disk = view.getUint16(eocd + 4, true);
    const count = view.getUint16(eocd + 10, true);
    const cdSize = view.getUint32(eocd + 12, true);
    const cdOffset = view.getUint32(eocd + 16, true);
    if (disk !== 0) throw new ExtractFailure("unsupported", "multi-part archives are not supported");
    if (count === 0xFFFF || cdOffset === 0xFFFFFFFF || cdSize === 0xFFFFFFFF) {
      throw new ExtractFailure("unsupported", "ZIP64 archives are not supported");
    }
    if (count > MAX_ENTRIES) throw new ExtractFailure("oversize", `the archive holds more than ${MAX_ENTRIES} entries`);
    if (cdOffset + cdSize > bytes.length) throw corrupt("directory past the end");

    const entries = new Map<string, ZipEntry>();
    const ranges: Array<[start: number, end: number]> = [];
    const decoder = new TextDecoder();
    let p = cdOffset;
    for (let i = 0; i < count; i++) {
      if (p + 46 > bytes.length || view.getUint32(p, true) !== CDH_SIG) throw corrupt("bad directory entry");
      const nameLen = view.getUint16(p + 28, true);
      const extraLen = view.getUint16(p + 30, true);
      const commentLen = view.getUint16(p + 32, true);
      if (p + 46 + nameLen > bytes.length) throw corrupt("entry name past the end");
      const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
      const localOffset = view.getUint32(p + 42, true);
      const compressedSize = view.getUint32(p + 20, true);
      if (localOffset + 30 > cdOffset || view.getUint32(localOffset, true) !== LFH_SIG) throw corrupt("bad entry header");
      const dataStart = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > cdOffset) throw corrupt("entry past the end");
      ranges.push([localOffset, dataEnd]);
      if (!entries.has(name)) {
        entries.set(name, {
          flags: view.getUint16(p + 8, true),
          method: view.getUint16(p + 10, true),
          compressedSize,
          size: view.getUint32(p + 24, true),
          dataStart,
        });
      }
      p += 46 + nameLen + extraLen + commentLen;
    }
    // Each entry owns its own stretch of the file: two entries sharing or
    // overlapping one header or stream would unpack the same bytes twice.
    ranges.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < ranges.length; i++) {
      if (ranges[i]![0] < ranges[i - 1]![1]) throw corrupt("entries overlap");
    }
    return new ZipArchive(bytes, entries, maxTotalBytes);
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  /**
   * The entry's bytes, or undefined when the archive has no such entry. One
   * read unpacks at most `maxBytes`, and all reads together at most the
   * archive's total budget.
   */
  read(name: string, maxBytes: number): Uint8Array | undefined {
    const e = this.entries.get(name);
    if (!e) return undefined;
    if (e.flags & 0x1) throw new ExtractFailure("encrypted", "the document is password-protected");
    const left = this.maxTotalBytes - this.unpacked;
    const limit = Math.min(maxBytes, left);
    const overLimit = () => (limit < maxBytes ? archiveTooLarge(this.maxTotalBytes) : tooLarge(name, maxBytes));
    if (limit <= 0) throw overLimit();
    const raw = this.bytes.subarray(e.dataStart, e.dataStart + e.compressedSize);
    let out: Uint8Array;
    if (e.method === 0) {
      if (raw.length > limit) throw overLimit();
      out = raw;
    } else if (e.method === 8) {
      try {
        out = inflateRawSync(raw, { maxOutputLength: limit });
      } catch (err) {
        if (err instanceof RangeError) throw overLimit();
        throw corrupt("an entry does not unpack");
      }
    } else {
      throw new ExtractFailure("unsupported", `compression method ${e.method} is not supported`);
    }
    this.unpacked += out.length;
    return out;
  }

  readText(name: string, maxBytes: number): string | undefined {
    const b = this.read(name, maxBytes);
    return b === undefined ? undefined : new TextDecoder().decode(b);
  }
}

function tooLarge(name: string, maxBytes: number): ExtractFailure {
  return new ExtractFailure("oversize", `${name} unpacks past ${maxBytes} bytes`);
}

function archiveTooLarge(maxTotalBytes: number): ExtractFailure {
  return new ExtractFailure("oversize", `the archive unpacks past ${maxTotalBytes} bytes`);
}

function findEocd(bytes: Uint8Array, view: DataView): number {
  const stop = Math.max(0, bytes.length - EOCD_SEARCH);
  for (let i = bytes.length - EOCD_MIN; i >= stop; i--) {
    if (view.getUint32(i, true) === EOCD_SIG) return i;
  }
  return -1;
}
