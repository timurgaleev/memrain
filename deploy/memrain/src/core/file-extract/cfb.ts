/**
 * A read-only reader for OLE compound files (MS-CFB), the container behind
 * Word 97-2003 (.doc), Excel 97-2003 (.xls), PowerPoint 97-2003 (.ppt),
 * Outlook messages (.msg) and password-protected OOXML files. It reads the
 * header, the sector allocation tables and the directory, and returns a
 * stream's bytes on demand.
 *
 * Every sector chain is walked with a step limit (the number of sectors the
 * file can hold), so a looping chain stops instead of spinning, and a stream
 * never yields more bytes than the file holds. Names compare case-insensitively,
 * as the format specifies; paths join storage names with `/`.
 */
import { ExtractFailure } from "./budget.ts";

const MAGIC = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];
const HEADER_BYTES = 512;
const HEADER_DIFAT_ENTRIES = 109;
const DIR_ENTRY_BYTES = 128;
const MINI_SECTOR_BYTES = 64;
const NO_STREAM = 0xFFFFFFFF;
/** Sector ids at and above this one are markers (free, end of chain, FAT, DIFAT), not sectors. */
const MAX_REG_SECT = 0xFFFFFFFA;
/** Directory entries at most; a real document holds a few hundred, a large message a few thousand. */
const MAX_DIR_ENTRIES = 50_000;
/** Storages nested at most; a message with embedded messages goes two levels down for each. */
const MAX_STORAGE_DEPTH = 32;
/** Characters of all entry paths together; each path repeats its parents' names. */
const MAX_PATH_CHARS = 4_000_000;

const TYPE_STORAGE = 1;
const TYPE_STREAM = 2;
const TYPE_ROOT = 5;

interface DirEntry {
  readonly name: string;
  readonly type: number;
  readonly left: number;
  readonly right: number;
  readonly child: number;
  readonly start: number;
  readonly size: number;
}

function corrupt(why: string): ExtractFailure {
  return new ExtractFailure("corrupt", `the compound file is damaged (${why})`);
}

export function isCompoundFile(bytes: Uint8Array): boolean {
  return bytes.length >= MAGIC.length && MAGIC.every((b, i) => bytes[i] === b);
}

export class CompoundFile {
  private constructor(
    private readonly bytes: Uint8Array,
    private readonly sectorBytes: number,
    private readonly sectorCount: number,
    private readonly miniCutoff: number,
    private readonly fat: Uint32Array,
    private readonly miniFat: Uint32Array,
    private readonly miniStream: Uint8Array,
    /** Upper-cased path → entry; storages and streams alike. */
    private readonly paths: ReadonlyMap<string, DirEntry>,
  ) {}

  static open(bytes: Uint8Array): CompoundFile {
    if (!isCompoundFile(bytes) || bytes.length < HEADER_BYTES) throw corrupt("no compound file header");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const sectorShift = view.getUint16(0x1E, true);
    if (view.getUint16(0x1C, true) !== 0xFFFE || (sectorShift !== 9 && sectorShift !== 12)) throw corrupt("bad header");
    const sectorBytes = 1 << sectorShift;
    const sectorCount = Math.max(0, Math.floor((bytes.length - HEADER_BYTES) / sectorBytes) + 1);

    const sectorAt = (id: number): number => sectorOffset(id, sectorBytes, bytes.length);

    // The FAT's own sectors: 109 in the header, the rest in a DIFAT chain.
    const fatSectors: number[] = [];
    const fatCount = view.getUint32(0x2C, true);
    if (fatCount > sectorCount) throw corrupt("more FAT sectors than the file holds");
    for (let i = 0; i < HEADER_DIFAT_ENTRIES && fatSectors.length < fatCount; i++) {
      fatSectors.push(view.getUint32(0x4C + i * 4, true));
    }
    let difat = view.getUint32(0x44, true);
    const perDifat = sectorBytes / 4 - 1;
    for (let steps = 0; fatSectors.length < fatCount && difat < MAX_REG_SECT; steps++) {
      if (steps > sectorCount) throw corrupt("the DIFAT chain loops");
      const at = sectorAt(difat);
      for (let i = 0; i < perDifat && fatSectors.length < fatCount; i++) fatSectors.push(readU32(bytes, at + i * 4));
      difat = readU32(bytes, at + perDifat * 4);
    }
    if (fatSectors.length < fatCount) throw corrupt("the FAT is incomplete");

    const fat = new Uint32Array(fatSectors.length * (sectorBytes / 4));
    fatSectors.forEach((id, n) => {
      const at = sectorAt(id);
      for (let i = 0; i < sectorBytes / 4; i++) fat[n * (sectorBytes / 4) + i] = readU32(bytes, at + i * 4);
    });

    const chain = (start: number, limit: number): Uint8Array => readChain(bytes, fat, start, sectorBytes, limit, sectorAt, sectorCount);
    const directory = chain(view.getUint32(0x30, true), bytes.length);
    const entries = parseDirectory(directory);
    const root = entries[0];
    if (root?.type !== TYPE_ROOT) throw corrupt("no root entry");

    const miniFat = toU32(chain(view.getUint32(0x3C, true), bytes.length));
    const miniStream = root.start >= MAX_REG_SECT ? new Uint8Array(0) : chain(root.start, Math.min(root.size, bytes.length));
    return new CompoundFile(bytes, sectorBytes, sectorCount, view.getUint32(0x38, true), fat, miniFat, miniStream, indexPaths(entries));
  }

  /** True when a stream or storage sits at this path. */
  has(path: string): boolean {
    return this.paths.has(path.toUpperCase());
  }

  /** Names of the entries directly inside a storage ("" for the root). */
  children(storage = ""): string[] {
    const prefix = storage === "" ? "" : `${storage.toUpperCase()}/`;
    const out: string[] = [];
    for (const [path, entry] of this.paths) {
      if (path.startsWith(prefix) && !path.slice(prefix.length).includes("/")) out.push(entry.name);
    }
    return out;
  }

  /**
   * A stream's bytes, or undefined when no stream sits at the path. At most
   * `maxBytes` are read; a stream whose sectors run out early is cut there.
   */
  read(path: string, maxBytes = this.bytes.length): Uint8Array | undefined {
    const entry = this.paths.get(path.toUpperCase());
    if (entry?.type !== TYPE_STREAM) return undefined;
    const want = Math.min(entry.size, maxBytes);
    if (entry.size < this.miniCutoff) {
      return readChain(this.miniStream, this.miniFat, entry.start, MINI_SECTOR_BYTES, want, (id) => {
        if (id >= MAX_REG_SECT || (id + 1) * MINI_SECTOR_BYTES > this.miniStream.length) throw corrupt("a mini sector lies past the mini stream");
        return id * MINI_SECTOR_BYTES;
      }, Math.ceil(this.miniStream.length / MINI_SECTOR_BYTES));
    }
    return readChain(this.bytes, this.fat, entry.start, this.sectorBytes, want, id => sectorOffset(id, this.sectorBytes, this.bytes.length), this.sectorCount);
  }
}

/** Where sector `id` starts; a sector may be cut short by the end of the file, but must start inside it. */
function sectorOffset(id: number, sectorBytes: number, fileBytes: number): number {
  if (id >= MAX_REG_SECT) throw corrupt("a chain points past its end");
  const at = (id + 1) * sectorBytes;
  if (at >= fileBytes) throw corrupt("a sector lies past the end of the file");
  return at;
}

function readU32(bytes: Uint8Array, at: number): number {
  if (at + 4 > bytes.length) throw corrupt("a table runs past the end of the file");
  return (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)) >>> 0;
}

function toU32(bytes: Uint8Array): Uint32Array {
  const out = new Uint32Array(Math.floor(bytes.length / 4));
  for (let i = 0; i < out.length; i++) out[i] = readU32(bytes, i * 4);
  return out;
}

/**
 * Follow a sector chain from `start`, copying up to `limit` bytes. `maxSteps`
 * (the sectors there are) stops a chain that loops back on itself.
 */
function readChain(
  source: Uint8Array, table: Uint32Array, start: number, sectorBytes: number, limit: number,
  offsetOf: (id: number) => number, maxSteps: number,
): Uint8Array {
  const pieces: Uint8Array[] = [];
  let read = 0;
  let id = start;
  for (let steps = 0; read < limit && id < MAX_REG_SECT; steps++) {
    if (steps >= maxSteps) throw corrupt("a sector chain loops");
    const at = offsetOf(id);
    const piece = source.subarray(at, Math.min(at + sectorBytes, source.length, at + limit - read));
    pieces.push(piece);
    read += piece.length;
    if (id >= table.length) throw corrupt("a chain leaves its allocation table");
    id = table[id]!;
  }
  return new Uint8Array(Buffer.concat(pieces, read));
}

function parseDirectory(dir: Uint8Array): DirEntry[] {
  const view = new DataView(dir.buffer, dir.byteOffset, dir.byteLength);
  const count = Math.floor(dir.length / DIR_ENTRY_BYTES);
  if (count > MAX_DIR_ENTRIES) throw new ExtractFailure("oversize", `the compound file has more than ${MAX_DIR_ENTRIES} directory entries`);
  const entries: DirEntry[] = [];
  for (let i = 0; i < count; i++) {
    const at = i * DIR_ENTRY_BYTES;
    const nameBytes = Math.min(view.getUint16(at + 0x40, true), 64);
    const name = new TextDecoder("utf-16le").decode(dir.subarray(at, at + Math.max(0, nameBytes - 2)));
    entries.push({
      name,
      type: dir[at + 0x42]!,
      left: view.getUint32(at + 0x44, true),
      right: view.getUint32(at + 0x48, true),
      child: view.getUint32(at + 0x4C, true),
      start: view.getUint32(at + 0x74, true),
      // Version 3 files leave the high half of the size undefined; no stream here is near 4 GiB.
      size: view.getUint32(at + 0x78, true),
    });
  }
  return entries;
}

/**
 * Every entry reachable from the root, by upper-cased path. An entry is
 * visited once, so a looping tree ends; storages nest at most
 * MAX_STORAGE_DEPTH deep and all paths together hold at most MAX_PATH_CHARS,
 * so a deep chain of storages cannot make the copied paths grow quadratically.
 */
function indexPaths(entries: readonly DirEntry[]): Map<string, DirEntry> {
  const out = new Map<string, DirEntry>();
  const seen = new Set<number>();
  const stack: Array<{ id: number; prefix: string; depth: number }> = [{ id: entries[0]!.child, prefix: "", depth: 0 }];
  let chars = 0;
  while (stack.length > 0) {
    const { id, prefix, depth } = stack.pop()!;
    if (id === NO_STREAM || id >= entries.length || seen.has(id)) continue;
    seen.add(id);
    const entry = entries[id]!;
    stack.push({ id: entry.left, prefix, depth }, { id: entry.right, prefix, depth });
    if (entry.type !== TYPE_STREAM && entry.type !== TYPE_STORAGE) continue;
    const path = `${prefix}${entry.name.toUpperCase()}`;
    chars += path.length;
    if (chars > MAX_PATH_CHARS) throw new ExtractFailure("oversize", "the compound file's directory paths are too long");
    out.set(path, entry);
    if (entry.type === TYPE_STORAGE) {
      if (depth + 1 > MAX_STORAGE_DEPTH) throw corrupt("storages nest too deep");
      stack.push({ id: entry.child, prefix: `${path}/`, depth: depth + 1 });
    }
  }
  return out;
}
