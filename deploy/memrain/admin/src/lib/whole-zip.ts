/** Whether the archive is as its writer closes one (core/zip-writer.ts): the directory in its place, every entry in it, manifest.json last. */
export async function wholeZip(blob: Blob): Promise<boolean> {
  const read = async (from: number, to: number) => new DataView(await blob.slice(from, to).arrayBuffer());
  let end = blob.size - 22;
  if (end < 0) return false;
  const last = await read(end, blob.size);
  if (last.getUint32(0, true) !== 0x06054b50) return false;
  let files = last.getUint16(10, true), length = last.getUint32(12, true), start = last.getUint32(16, true);
  if (files === 0xffff || length === 0xffffffff || start === 0xffffffff) {
    // ZIP64: the real numbers stand in 76 bytes before the last 22.
    end -= 76;
    if (end < 0) return false;
    const large = await read(end, end + 76);
    if (large.getUint32(0, true) !== 0x06064b50 || large.getUint32(56, true) !== 0x07064b50) return false;
    files = Number(large.getBigUint64(32, true));
    length = Number(large.getBigUint64(40, true));
    start = Number(large.getBigUint64(48, true));
  }
  if (start + length !== end) return false;
  const directory = await read(start, end);
  let at = 0, named = 0, name = 0;
  while (at + 46 <= length && directory.getUint32(at, true) === 0x02014b50) {
    named = directory.getUint16(at + 28, true);
    name = at + 46;
    at = name + named + directory.getUint16(at + 30, true) + directory.getUint16(at + 32, true);
    files--;
  }
  return files === 0 && at === length && new TextDecoder().decode(directory.buffer.slice(name, name + named)) === "manifest.json";
}
