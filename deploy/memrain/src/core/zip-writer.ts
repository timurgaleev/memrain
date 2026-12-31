/**
 * core/zip-writer.ts — writes a ZIP piece by piece, for a download that never stands in memory whole. Each file is
 * deflated on its own and its bytes are handed out at once; only the directory, about 100 bytes a file, is kept until
 * `end()`. An archive without that last part does not open, so one that broke off cannot pass for a complete one.
 */
import { crc32, deflateRaw } from "node:zlib";
import { promisify } from "node:util";

const deflate = promisify(deflateRaw) as (data: Uint8Array) => Promise<Buffer>;
const MAX16 = 0xFFFF;
const MAX32 = 0xFFFFFFFF;
const UTF8_NAME = 0x0800;
const DEFLATED = 8;

/** MS-DOS date and time, which start in 1980 and count two seconds at a time. */
function dosTime(at: Date): [time: number, date: number] {
  if (!(at.getUTCFullYear() >= 1980)) return [0, 0x21];
  return [
    (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | (at.getUTCSeconds() >> 1),
    ((at.getUTCFullYear() - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate(),
  ];
}

export class ZipWriter {
  private readonly directory: Buffer[] = [];
  private offset = 0;

  /** Everything handed out so far, in bytes. */
  get size(): number { return this.offset; }

  /** The bytes of one file. A single one must stay under 4 GB. */
  async file(name: string, text: string, at: Date): Promise<Buffer> {
    const raw = Buffer.from(text, "utf8");
    const data = await deflate(raw);
    const named = Buffer.from(name, "utf8");
    const [time, date] = dosTime(at);
    const about = Buffer.alloc(26);
    about.writeUInt16LE(20, 0);
    about.writeUInt16LE(UTF8_NAME, 2);
    about.writeUInt16LE(DEFLATED, 4);
    about.writeUInt16LE(time, 6);
    about.writeUInt16LE(date, 8);
    about.writeUInt32LE(crc32(raw), 10);
    about.writeUInt32LE(data.length, 14);
    about.writeUInt32LE(raw.length, 18);
    about.writeUInt16LE(named.length, 22);

    // Past 4 GB the offset moves into the ZIP64 field.
    const far = this.offset >= MAX32;
    const extra = Buffer.alloc(far ? 12 : 0);
    if (far) {
      extra.writeUInt16LE(1, 0);
      extra.writeUInt16LE(8, 2);
      extra.writeBigUInt64LE(BigInt(this.offset), 4);
    }
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014B50, 0);
    entry.writeUInt16LE(far ? 45 : 20, 4);
    about.copy(entry, 6);
    entry.writeUInt16LE(extra.length, 30);
    entry.writeUInt32LE(far ? MAX32 : this.offset, 42);
    this.directory.push(Buffer.concat([entry, named, extra]));

    const out = Buffer.concat([Buffer.from([0x50, 0x4B, 3, 4]), about, named, data]);
    this.offset += out.length;
    return out;
  }

  /** The directory that makes the archive one. */
  end(): Buffer {
    const directory = Buffer.concat(this.directory);
    const files = this.directory.length;
    const large = files >= MAX16 || directory.length >= MAX32 || this.offset >= MAX32;
    const tail = Buffer.alloc(large ? 76 : 0);
    if (large) {
      tail.writeUInt32LE(0x06064B50, 0);
      tail.writeBigUInt64LE(44n, 4);
      tail.writeUInt16LE(45, 12);
      tail.writeUInt16LE(45, 14);
      tail.writeBigUInt64LE(BigInt(files), 24);
      tail.writeBigUInt64LE(BigInt(files), 32);
      tail.writeBigUInt64LE(BigInt(directory.length), 40);
      tail.writeBigUInt64LE(BigInt(this.offset), 48);
      tail.writeUInt32LE(0x07064B50, 56);
      tail.writeBigUInt64LE(BigInt(this.offset + directory.length), 64);
      tail.writeUInt32LE(1, 72);
    }
    const last = Buffer.alloc(22);
    last.writeUInt32LE(0x06054B50, 0);
    last.writeUInt16LE(Math.min(files, MAX16), 8);
    last.writeUInt16LE(Math.min(files, MAX16), 10);
    last.writeUInt32LE(Math.min(directory.length, MAX32), 12);
    last.writeUInt32LE(Math.min(this.offset, MAX32), 16);
    return Buffer.concat([directory, tail, last]);
  }
}
