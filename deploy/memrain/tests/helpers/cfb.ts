/**
 * A minimal OLE compound file writer (version 3, 512-byte sectors), for
 * Outlook messages and damaged or encrypted variants the fixtures do not
 * cover. Paths use `/` between storages; storages are created as needed.
 * Streams under 4096 bytes go to the mini stream, as the format requires.
 */
const SECTOR = 512;
const MINI = 64;
const CUTOFF = 4096;
const FREE = 0xFFFFFFFF;
const END = 0xFFFFFFFE;
const FAT_MARK = 0xFFFFFFFD;
const NONE = 0xFFFFFFFF;

interface Node {
  name: string;
  type: 1 | 2 | 5;
  data?: Uint8Array;
  children: Node[];
  start: number;
  size: number;
}

function sectorsFor(bytes: number, unit: number): number {
  return Math.ceil(bytes / unit);
}

export function makeCfb(streams: Record<string, string | Uint8Array>): Uint8Array {
  const root: Node = { name: "Root Entry", type: 5, children: [], start: END, size: 0 };
  for (const [path, content] of Object.entries(streams)) {
    const parts = path.split("/");
    let dir = root;
    for (const name of parts.slice(0, -1)) {
      let next = dir.children.find((c) => c.name === name && c.type === 1);
      if (!next) {
        next = { name, type: 1, children: [], start: 0, size: 0 };
        dir.children.push(next);
      }
      dir = next;
    }
    const data = typeof content === "string" ? new TextEncoder().encode(content) : content;
    dir.children.push({ name: parts.at(-1)!, type: 2, data, children: [], start: END, size: data.length });
  }

  const nodes: Node[] = [];
  const visit = (n: Node) => {
    nodes.push(n);
    n.children.forEach(visit);
  };
  visit(root);
  const streamsOnly = nodes.filter((n) => n.type === 2);
  const small = streamsOnly.filter((n) => n.size < CUTOFF);
  const large = streamsOnly.filter((n) => n.size >= CUTOFF);

  // The mini stream and its allocation table.
  const miniFat: number[] = [];
  const miniChunks: Uint8Array[] = [];
  for (const n of small) {
    const count = sectorsFor(n.size, MINI);
    n.start = count === 0 ? END : miniFat.length;
    for (let i = 0; i < count; i++) miniFat.push(i === count - 1 ? END : miniFat.length + 1);
    const padded = new Uint8Array(count * MINI);
    padded.set(n.data!);
    miniChunks.push(padded);
  }
  const miniStream = new Uint8Array(Buffer.concat(miniChunks));
  root.size = miniStream.length;

  const dirSectors = sectorsFor(nodes.length * 128, SECTOR);
  const miniFatSectors = sectorsFor(miniFat.length * 4, SECTOR);
  const miniStreamSectors = sectorsFor(miniStream.length, SECTOR);
  const largeSectors = large.reduce((s, n) => s + sectorsFor(n.size, SECTOR), 0);
  const body = dirSectors + miniFatSectors + miniStreamSectors + largeSectors;
  let fatSectors = 1;
  while (fatSectors * (SECTOR / 4) < fatSectors + body) fatSectors++;
  if (fatSectors > 109) throw new Error("makeCfb: file too large for a header-only DIFAT");

  const fat: number[] = Array.from<number>({ length: fatSectors * (SECTOR / 4) }).fill(FREE);
  let next = 0;
  const allocate = (count: number): number => {
    if (count === 0) return END;
    const start = next;
    for (let i = 0; i < count; i++) fat[next + i] = i === count - 1 ? END : next + i + 1;
    next += count;
    return start;
  };
  for (let i = 0; i < fatSectors; i++) fat[next++] = FAT_MARK;
  const dirStart = allocate(dirSectors);
  const miniFatStart = allocate(miniFatSectors);
  root.start = allocate(miniStreamSectors);
  for (const n of large) n.start = allocate(sectorsFor(n.size, SECTOR));

  const out = new Uint8Array(SECTOR * (1 + next));
  const view = new DataView(out.buffer);
  out.set([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]);
  view.setUint16(0x18, 0x003E, true);
  view.setUint16(0x1A, 3, true);
  view.setUint16(0x1C, 0xFFFE, true);
  view.setUint16(0x1E, 9, true);
  view.setUint16(0x20, 6, true);
  view.setUint32(0x2C, fatSectors, true);
  view.setUint32(0x30, dirStart, true);
  view.setUint32(0x38, CUTOFF, true);
  view.setUint32(0x3C, miniFatSectors === 0 ? END : miniFatStart, true);
  view.setUint32(0x40, miniFatSectors, true);
  view.setUint32(0x44, END, true);
  for (let i = 0; i < 109; i++) view.setUint32(0x4C + i * 4, i < fatSectors ? i : FREE, true);

  const at = (sector: number) => SECTOR * (sector + 1);
  fat.forEach((v, i) => view.setUint32(at(0) + i * 4, v, true));
  const dirAt = at(dirStart);
  nodes.forEach((n, i) => {
    const e = dirAt + i * 128;
    const name = n.name.slice(0, 31);
    for (let c = 0; c < name.length; c++) view.setUint16(e + c * 2, name.charCodeAt(c), true);
    view.setUint16(e + 0x40, (name.length + 1) * 2, true);
    out[e + 0x42] = n.type;
    out[e + 0x43] = 1;
    // Children hang off the first child as a chain of right siblings.
    view.setUint32(e + 0x44, NONE, true);
    view.setUint32(e + 0x48, NONE, true);
    view.setUint32(e + 0x4C, n.children.length > 0 ? nodes.indexOf(n.children[0]!) : NONE, true);
    view.setUint32(e + 0x74, n.start, true);
    view.setUint32(e + 0x78, n.size, true);
  });
  for (const n of nodes) {
    n.children.forEach((c, i) => {
      const sibling = n.children[i + 1];
      if (sibling) view.setUint32(dirAt + nodes.indexOf(c) * 128 + 0x48, nodes.indexOf(sibling), true);
    });
  }
  // Unused directory slots are empty entries.
  for (let i = nodes.length; i < dirSectors * 4; i++) {
    for (const off of [0x44, 0x48, 0x4C]) view.setUint32(dirAt + i * 128 + off, NONE, true);
  }
  miniFat.forEach((v, i) => view.setUint32(at(miniFatStart) + i * 4, v, true));
  for (let i = miniFat.length; i < miniFatSectors * (SECTOR / 4); i++) view.setUint32(at(miniFatStart) + i * 4, FREE, true);
  if (miniStream.length > 0) out.set(miniStream, at(root.start));
  for (const n of large) out.set(n.data!, at(n.start));
  return out;
}
