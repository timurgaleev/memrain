/**
 * core/file-extract.ts — Word, Excel and PowerPoint 97-2003 files and Outlook
 * messages, all OLE compound files. quarterly.doc, sheets.xls and slides.ppt
 * were saved by LibreOffice from the .docx, .xlsx and .pptx fixtures, so
 * their text matches; messages and damaged or encrypted variants are built
 * in-test with `makeCfb`.
 */
import { describe, expect, it, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { documentFormat, extractText, type ExtractResult, unsupportedRefusalIsStale } from "../src/core/file-extract.ts";
import { CompoundFile } from "../src/core/file-extract/cfb.ts";
import { CHILD_ENTRY } from "../src/core/file-extract/isolate.ts";
import { makeCfb } from "./helpers/cfb.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "documents");

function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

function ok(r: ExtractResult): Extract<ExtractResult, { ok: true }> {
  if (!r.ok) throw new Error(`expected text, got ${r.code}: ${r.reason}`);
  return r;
}

function failed(r: ExtractResult): Extract<ExtractResult, { ok: false }> {
  if (r.ok) throw new Error(`expected a refusal, got text: ${r.text.slice(0, 80)}`);
  return r;
}

/** The fixture's streams written into a new compound file, with `patch` applied to each. */
function rewritten(name: string, patch: (path: string, data: Uint8Array) => Uint8Array): Uint8Array {
  const cfb = CompoundFile.open(fixture(name));
  const streams: Record<string, Uint8Array> = {};
  for (const path of cfb.children()) {
    const data = cfb.read(path);
    if (data) streams[path] = patch(path, new Uint8Array(data));
  }
  return makeCfb(streams);
}

const utf16 = (s: string) => new Uint8Array(Buffer.from(`${s}\0`, "utf16le"));
const tag = (id: number, type: number) => `__substg1.0_${id.toString(16).toUpperCase().padStart(4, "0")}${type.toString(16).toUpperCase().padStart(4, "0")}`;

/** A message's top-level property table: a 32-byte header, then 16-byte fixed-size entries. */
function propertyTable(entries: Array<{ id: number; type: number; value: bigint }>): Uint8Array {
  const out = new Uint8Array(32 + entries.length * 16);
  const view = new DataView(out.buffer);
  entries.forEach((e, i) => {
    view.setUint32(32 + i * 16, ((e.id << 16) | e.type) >>> 0, true);
    view.setUint32(32 + i * 16 + 4, 0x06, true);
    view.setBigUint64(32 + i * 16 + 8, e.value, true);
  });
  return out;
}

/** 2026-11-02T08:30:00Z as a FILETIME. */
const SENT = (BigInt(Date.parse("2026-11-02T08:30:00Z")) + 11_644_473_600_000n) * 10_000n;

function message(extra: Record<string, Uint8Array> = {}): Uint8Array {
  return makeCfb({
    "__properties_version1.0": propertyTable([{ id: 0x0039, type: 0x0040, value: SENT }]),
    [tag(0x0037, 0x1F)]: utf16("Quarterly numbers für Q3"),
    [tag(0x0042, 0x1F)]: utf16("Example Sender"),
    [tag(0x5D01, 0x1F)]: utf16("sender@example.com"),
    [tag(0x0E04, 0x1F)]: utf16("Team Lead; Finance"),
    [tag(0x0E03, 0x1F)]: utf16("Archive"),
    "__attach_version1.0_#00000000/__properties_version1.0": new Uint8Array(8),
    [`__attach_version1.0_#00000000/${tag(0x3707, 0x1F)}`]: utf16("forecast, final.xlsx"),
    [`__attach_version1.0_#00000000/${tag(0x3701, 0x0102)}`]: new TextEncoder().encode("ATTACHMENT-BODY-NEVER-READ"),
    [`__attach_version1.0_#00000001/${tag(0x3704, 0x1F)}`]: utf16("NOTES.TXT"),
    ...extra,
  });
}

describe("extractText for 97-2003 Office files", () => {
  it("reads a Word document's body text and table rows", async () => {
    const r = ok(await extractText(fixture("quarterly.doc"), "quarterly.doc"));
    expect([r.format, r.parts]).toEqual(["doc", 1]);
    expect(r.text).toBe("Quarterly review\nRevenue grew in the second quarter. Café orders rose — naïve forecasts missed it.\n"
      + "Region\tTotal\nNorth\t42\nSecond page: hiring plan for the second office.");
  });

  it("reads each Excel sheet under `## Sheet: <name>`, as the .xlsx twin reads", async () => {
    const xls = ok(await extractText(fixture("sheets.xls"), "sheets.xls"));
    const xlsx = ok(await extractText(fixture("sheets.xlsx"), "sheets.xlsx"));
    expect([xls.format, xls.parts]).toEqual(["xls", 2]);
    expect(xls.text).toBe(xlsx.text);
  });

  it("reads each PowerPoint slide under `## Slide <n>`, as the .pptx twin reads", async () => {
    const ppt = ok(await extractText(fixture("slides.ppt"), "slides.ppt"));
    expect([ppt.format, ppt.parts]).toEqual(["ppt", 2]);
    expect(ppt.text).toBe("## Slide 1\n\nRoadmap kickoff\nShip the folder source first\n\n## Slide 2\n\nRisks and owners");
  });

  it("caps rows per sheet and slides per deck", async () => {
    const xls = ok(await extractText(fixture("sheets.xls"), "sheets.xls", { maxRows: 1 }));
    expect(xls.truncated).toBe(true);
    expect(xls.text).toBe("## Sheet: Q1\n\nProduct\tUnits\n\n## Sheet: Q2\n\nGadget\t23.5");
    const ppt = ok(await extractText(fixture("slides.ppt"), "slides.ppt", { maxParts: 1 }));
    expect([ppt.parts, ppt.truncated]).toEqual([1, true]);
    expect(ppt.text).not.toContain("Slide 2");
  });

  it("tells the format from the streams inside, not the file name", async () => {
    expect(ok(await extractText(fixture("quarterly.doc"), "renamed.xls")).format).toBe("doc");
    expect(ok(await extractText(fixture("sheets.xls"), "report.doc")).format).toBe("xls");
    expect(ok(await extractText(fixture("slides.ppt"), "untitled")).format).toBe("ppt");
    expect(ok(await extractText(message(), "mail.bin")).format).toBe("msg");
    for (const [name, format] of [["quarterly.doc", "doc"], ["sheets.xls", "xls"], ["slides.ppt", "ppt"]] as const) {
      expect(documentFormat(fixture(name), "x")).toBe(format);
    }
    expect(documentFormat(message(), "x")).toBe("msg");
  });

  it("parses them in the supervised child process", async () => {
    const spawn = spyOn(Bun, "spawn");
    try {
      ok(await extractText(fixture("quarterly.doc"), "quarterly.doc"));
      // The child's command line ends with its entry script; the memory watch spawns `ps` beside it on macOS.
      expect(spawn.mock.calls.map((c) => (c[0] as string[]).at(-1))).toContain(CHILD_ENTRY);
    } finally {
      spawn.mockRestore();
    }
  });
});

describe("extractText for Outlook messages", () => {
  it("reads the header block, the plain body and attachment names, never an attachment's content", async () => {
    const r = ok(await extractText(message({ [tag(0x1000, 0x1F)]: utf16("Hello team,\r\nnumbers attached.\r\n") }), "q3.msg"));
    expect([r.format, r.parts]).toEqual(["msg", 1]);
    expect(r.text).toBe([
      "Subject: Quarterly numbers für Q3",
      "From: Example Sender <sender@example.com>",
      "To: Team Lead; Finance",
      "Cc: Archive",
      "Date: 2026-11-02T08:30:00.000Z",
      "Attachments: forecast, final.xlsx, NOTES.TXT",
      "",
      "Hello team,",
      "numbers attached.",
    ].join("\n"));
    expect(r.text).not.toContain("ATTACHMENT-BODY");
  });

  it("reads an HTML-only body as HTML", async () => {
    const html = "<html><head><script>steal()</script></head><body><p>Agenda &amp; notes</p><ul><li>budget</li></ul></body></html>";
    const r = ok(await extractText(message({ [tag(0x1013, 0x0102)]: new TextEncoder().encode(html) }), "q3.msg"));
    expect(r.text).toEndWith("\n\nAgenda & notes\n\n- budget");
    expect(r.text).not.toContain("steal");
  });

  it("decodes 8-bit properties by the message's code page", async () => {
    const r = ok(await extractText(makeCfb({
      "__properties_version1.0": propertyTable([{ id: 0x3FFD, type: 0x0003, value: 1252n }]),
      [tag(0x0037, 0x1E)]: new Uint8Array(Buffer.from("Größe\0", "latin1")),
      [tag(0x1000, 0x1E)]: new Uint8Array(Buffer.from("Grüße aus dem Büro", "latin1")),
    }), "x.msg"));
    expect(r.text).toBe("Subject: Größe\n\nGrüße aus dem Büro");
  });

  it("refuses a message with no text", async () => {
    expect(failed(await extractText(makeCfb({ "__properties_version1.0": propertyTable([]) }), "blank.msg")).code).toBe("empty");
  });
});

describe("extractText refusals for compound files", () => {
  it("refuses a password-protected Word document", async () => {
    // fEncrypted, bit 8 of the FIB's flags at offset 0x0A.
    const doc = rewritten("quarterly.doc", (path, d) => {
      if (path === "WordDocument") d[0x0B] = d[0x0B]! | 0x01;
      return d;
    });
    expect(failed(await extractText(doc, "locked.doc")).code).toBe("encrypted");
  });

  it("refuses a password-protected Excel workbook", async () => {
    // FILEPASS (XOR obfuscation) right after the workbook's BOF, where Excel writes it.
    const xls = rewritten("sheets.xls", (path, d) => {
      if (path !== "Workbook") return d;
      const bofEnd = 4 + (d[2]! | (d[3]! << 8));
      const filepass = new Uint8Array([0x2F, 0x00, 0x06, 0x00, 0, 0, 0x12, 0x34, 0x56, 0x78]);
      return new Uint8Array(Buffer.concat([d.subarray(0, bofEnd), filepass, d.subarray(bofEnd)]));
    });
    expect(failed(await extractText(xls, "locked.xls")).code).toBe("encrypted");
  });

  it("refuses a password-protected presentation", async () => {
    const ppt = rewritten("slides.ppt", (path, d) => {
      if (path === "Current User") new DataView(d.buffer).setUint32(12, 0xF3D1C4DF, true);
      return d;
    });
    expect(failed(await extractText(ppt, "locked.ppt")).code).toBe("encrypted");
  });

  it("refuses a password-protected OOXML package inside a compound file", async () => {
    const locked = makeCfb({ EncryptionInfo: new Uint8Array(64), EncryptedPackage: new Uint8Array(5000) });
    expect(failed(await extractText(locked, "budget.xlsx")).code).toBe("encrypted");
  });

  it("refuses damaged files with a reason instead of throwing", async () => {
    const doc = fixture("quarterly.doc");
    expect(failed(await extractText(doc.subarray(0, 2048), "cut.doc")).code).toBe("corrupt");
    const garbage = new Uint8Array(4096).map((_, i) => (i * 131) & 0xFF);
    garbage.set(doc.subarray(0, 8));
    expect(failed(await extractText(garbage, "noise.doc")).code).toBe("corrupt");
    // A sheet that starts past the end of its workbook stream.
    const xls = rewritten("sheets.xls", (path, d) => {
      if (path === "Workbook") return d.subarray(0, Math.floor(d.length / 2));
      return d;
    });
    expect(failed(await extractText(xls, "half.xls")).code).toBe("corrupt");
    // A damaged compound file is still named by its extension.
    expect(documentFormat(doc.subarray(0, 600), "cut.doc")).toBe("doc");
  });

  it("refuses a file over the input cap before parsing it", async () => {
    const r = failed(await extractText(fixture("slides.ppt"), "slides.ppt", { maxBytes: 4096 }));
    expect(r.code).toBe("oversize");
  });

  it("refuses a compound file that holds no document, and marks the refusal with the extractor's formats", async () => {
    const r = failed(await extractText(makeCfb({ Thumbnails: new Uint8Array(100) }), "Thumbs.db"));
    expect(r.code).toBe("unsupported");
    expect(unsupportedRefusalIsStale(r.code, r.reason)).toBe(false);
    // A refusal recorded before the extractor read these formats is read again.
    expect(unsupportedRefusalIsStale("unsupported", "not a supported document format")).toBe(true);
    expect(unsupportedRefusalIsStale("encrypted", "the document is password-protected")).toBe(false);
  });
});

/** Where the Clx (formatting runs, then the piece table) starts in a Word document's table stream. */
function clxOffset(word: Uint8Array): number {
  const view = new DataView(word.buffer, word.byteOffset, word.byteLength);
  let at = 32;
  at += 2 + view.getUint16(at, true) * 2;
  at += 2 + view.getUint16(at, true) * 4;
  return view.getUint32(at + 2 + 33 * 8, true);
}

/** A record header: version/instance, type, body length. */
function record(type: number, body: Uint8Array, container = false): Uint8Array {
  const out = new Uint8Array(8 + body.length);
  const view = new DataView(out.buffer);
  view.setUint16(0, container ? 0x000F : 0, true);
  view.setUint16(2, type, true);
  view.setUint32(4, body.length, true);
  out.set(body, 8);
  return out;
}

describe("extractText on crafted compound files", () => {
  // Value: protects=the child answers fast with a refusal; fails_when=a negative formatting-run length stops the
  // Clx walk from advancing and the child spins until it is killed (a timeout instead of `corrupt`).
  it("refuses a Word document whose formatting run has a negative length, without spinning", async () => {
    const doc = fixture("quarterly.doc");
    const clx = clxOffset(CompoundFile.open(doc).read("WordDocument")!);
    const crafted = rewritten("quarterly.doc", (path, d) => {
      // A Prc whose cbGrpprl reads -3 as a signed 16-bit value.
      if (path === "1Table") d.set([0x01, 0xFD, 0xFF], clx);
      return d;
    });
    const started = Date.now();
    const r = failed(await extractText(crafted, "spin.doc", { timeoutMs: 3_000 }));
    expect(r.code).toBe("corrupt");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  // Value: protects=the persist-directory walk is bounded; fails_when=many edits that all name one large directory
  // make the child read it once per edit, past the deadline.
  it("refuses a presentation whose edits all share one large persist directory, without spinning", async () => {
    // 500,000 one-offset entries, each for persist id 0: a Map lookup apiece.
    const entries = new Uint8Array(500_000 * 8);
    for (let i = 0; i < entries.length; i += 8) new DataView(entries.buffer).setUint32(i, 1 << 20, true);
    const directory = record(0x1772, entries);
    const edits: Uint8Array[] = [];
    const editCount = 5_000;
    const editBytes = 8 + 28;
    for (let i = 0; i < editCount; i++) {
      const body = new Uint8Array(28);
      const view = new DataView(body.buffer);
      const next = i + 1 < editCount ? directory.length + (i + 1) * editBytes : 0;
      view.setUint32(8, next, true);
      view.setUint32(12, 0, true);
      edits.push(record(0x0FF5, body));
    }
    const stream = new Uint8Array(Buffer.concat([directory, ...edits]));
    const currentBody = new Uint8Array(20);
    new DataView(currentBody.buffer).setUint32(4, 0xE391C05F, true);
    new DataView(currentBody.buffer).setUint32(8, directory.length, true);
    const ppt = makeCfb({ "Current User": record(0x0FF6, currentBody), "PowerPoint Document": stream });
    const started = Date.now();
    const r = failed(await extractText(ppt, "spin.ppt", { timeoutMs: 3_000 }));
    expect(r.code).toBe("corrupt");
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("extractText on records that overrun their bounds", () => {
  // Value: protects=a string is read only from its own record; fails_when=a sheet name whose count runs past its
  // BOUNDSHEET record is decoded from whatever bytes are there (or cut to an odd UTF-16 length) instead of refused.
  it("refuses a workbook whose sheet name runs past its record", async () => {
    const xls = rewritten("sheets.xls", (path, d) => {
      if (path !== "Workbook") return d;
      for (let at = 0; at + 4 <= d.length; at += 4 + (d[at + 2]! | (d[at + 3]! << 8))) {
        if ((d[at]! | (d[at + 1]! << 8)) === 0x0085) {
          d[at + 4 + 6] = 200;
          break;
        }
      }
      return d;
    });
    expect(failed(await extractText(xls, "overrun.xls")).code).toBe("corrupt");
  });

  // Value: protects=a slide list's records stay inside it; fails_when=a text atom that starts in the slide list but
  // ends past it is read as slide text.
  it("refuses a presentation whose slide list holds a record running past it", async () => {
    // The atom's body past the slide list reads, from the document's own walk, as an empty record of its own.
    const text = record(0x0FA0, record(0x0001, new Uint8Array(0)));
    const persistRef = new Uint8Array(4);
    new DataView(persistRef.buffer).setUint32(0, 99, true);
    const slideList = record(0x0FF0, new Uint8Array(Buffer.concat([record(0x03F3, persistRef), text.subarray(0, 8)])), true);
    const document = record(0x03E8, new Uint8Array(Buffer.concat([slideList, text.subarray(8)])), true);
    const dirBody = new Uint8Array(8);
    new DataView(dirBody.buffer).setUint32(0, (1 << 20) | 1, true);
    const directory = record(0x1772, dirBody);
    const editBody = new Uint8Array(28);
    new DataView(editBody.buffer).setUint32(12, document.length, true);
    new DataView(editBody.buffer).setUint32(16, 1, true);
    const stream = new Uint8Array(Buffer.concat([document, directory, record(0x0FF5, editBody)]));
    const currentBody = new Uint8Array(20);
    new DataView(currentBody.buffer).setUint32(4, 0xE391C05F, true);
    new DataView(currentBody.buffer).setUint32(8, document.length + directory.length, true);
    const ppt = makeCfb({ "Current User": record(0x0FF6, currentBody), "PowerPoint Document": stream });
    expect(failed(await extractText(ppt, "overrun.ppt")).code).toBe("corrupt");
  });
});

describe("compound file directory bounds", () => {
  // Value: protects=indexing a directory stays linear; fails_when=a chain of thousands of nested storages is indexed
  // in full, every path copying all its parents' names (quadratic time and memory before any text is read).
  it("refuses storages nested past the depth cap", async () => {
    const path = [...Array.from({ length: 3_000 }, () => "S".repeat(31)), "WordDocument"].join("/");
    const r = failed(await extractText(makeCfb({ [path]: new Uint8Array(10) }), "deep.doc"));
    expect(r.code).toBe("corrupt");
    expect(() => CompoundFile.open(makeCfb({ [path]: new Uint8Array(10) }))).toThrow(/nest too deep/);
  });

  // Value: protects=the paths copied while indexing stay bounded under the depth cap too; fails_when=thousands of
  // streams under a 20-deep chain of long names are indexed, each with its full parent path.
  it("refuses a directory whose paths together run past the cap", async () => {
    const parent = Array.from({ length: 20 }, () => "S".repeat(31)).join("/");
    const streams = Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`${parent}/n${i}`, new Uint8Array(0)]));
    const r = failed(await extractText(makeCfb(streams), "wide.doc"));
    expect(r.code).toBe("oversize");
  });

  it("still reads storages nested a few levels, as messages with embedded messages are", () => {
    const path = [...Array.from({ length: 8 }, (_, i) => `__attach_version1.0_#0000000${i}`), "__substg1.0_0037001F"].join("/");
    expect(CompoundFile.open(makeCfb({ [path]: utf16("x") })).read(path)?.length).toBe(4);
  });
});
