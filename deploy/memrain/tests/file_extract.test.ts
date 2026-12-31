/**
 * core/file-extract.ts — documents to text. Fixtures under
 * tests/fixtures/documents were saved by LibreOffice from one short source
 * (two PDF pages, a two-row table) plus a two-sheet workbook and a two-slide
 * deck; synthetic archives are built in-test with `makeZip`.
 */
import { describe, expect, it } from "bun:test";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createDeflate } from "node:zlib";
import { documentFormat, extractLimitsFromEnv, extractText, type ExtractResult, refusalIsStale } from "../src/core/file-extract.ts";
import { TextBudget } from "../src/core/file-extract/budget.ts";
import { ZipArchive } from "../src/core/file-extract/zip.ts";
import { makeCfb } from "./helpers/cfb.ts";
import { makeZip as zip } from "./helpers/zip.ts";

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

const docxBody = (runs: string) =>
  `<?xml version="1.0"?><w:document xmlns:w="w"><w:body>${runs}</w:body></w:document>`;

/** A one-sheet workbook whose single row has `cells` cells, each the shared string `value`. */
function xlsxRepeating(value: string, cells: number): Uint8Array {
  return zip({
    "xl/workbook.xml": `<workbook xmlns:r="r"><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/sharedStrings.xml": `<sst><si><t>${value}</t></si></sst>`,
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1">${"<c t=\"s\"><v>0</v></c>".repeat(cells)}</row></sheetData></worksheet>`,
  });
}

/** A PDF with one page per entry of `pages`, each showing that text; an empty one is a page without a text layer. */
function textPdf(pages: string[]): Uint8Array {
  const kids = pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ");
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    `<</Type/Pages/Kids[${kids}]/Count ${pages.length}>>`,
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>",
    ...pages.flatMap((text, i) => {
      const stream = text === "" ? "0 0 100 100 re f" : `BT /F1 12 Tf 72 700 Td (${text}) Tj ET`;
      return [
        `<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 3 0 R>>>>/Contents ${5 + i * 2} 0 R>>`,
        `<</Length ${stream.length}>>stream\n${stream}\nendstream`,
      ];
    }),
  ];
  let body = "%PDF-1.4\n";
  const offsets = objects.map((o, i) => {
    const at = body.length;
    body += `${i + 1} 0 obj${o}endobj\n`;
    return at;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`
    + `trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(body);
}

/**
 * A one-page PDF whose content stream inflates to `mib` MiB of drawing
 * operators: small on disk, slow and memory-hungry for pdf.js to parse.
 */
async function inflatingPdf(mib: number): Promise<Uint8Array> {
  const deflate = createDeflate({ level: 1 });
  const out: Buffer[] = [];
  deflate.on("data", (c: Buffer) => out.push(c));
  const ended = once(deflate, "end");
  const chunk = Buffer.alloc(1024 * 1024, "1 0 0 1 0 0 cm\n");
  for (let i = 0; i < mib; i++) {
    if (!deflate.write(chunk)) await once(deflate, "drain");
  }
  deflate.end();
  await ended;
  const stream = Buffer.concat(out);
  const parts: Buffer[] = [];
  const offsets: number[] = [];
  let length = 0;
  const add = (b: string | Buffer) => {
    const buf = typeof b === "string" ? Buffer.from(b, "latin1") : b;
    parts.push(buf);
    length += buf.length;
  };
  add("%PDF-1.4\n");
  for (const obj of [
    "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n",
    "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n",
    "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R>>endobj\n",
  ]) {
    offsets.push(length);
    add(obj);
  }
  offsets.push(length);
  add(`4 0 obj<</Length ${stream.length}/Filter/FlateDecode>>stream\n`);
  add(stream);
  add("\nendstream endobj\n");
  const xref = length;
  add(`xref\n0 5\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`);
  add(`trailer<</Size 5/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`);
  return new Uint8Array(Buffer.concat(parts));
}

/** The longest pause, in ms, between ticks of a 10 ms timer while it runs. */
function eventLoopGaps(): { stop: () => number } {
  let last = Date.now();
  let worst = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    worst = Math.max(worst, now - last);
    last = now;
  }, 10);
  return {
    stop: () => {
      clearInterval(timer);
      return worst;
    },
  };
}

describe("extractText per format", () => {
  it("reads a PDF page by page under `## Page <n>`", async () => {
    // A Buffer, as readFileSync returns it: pdf.js itself refuses one.
    const r = ok(await extractText(readFileSync(join(FIXTURES, "quarterly.pdf")), "quarterly.pdf"));
    expect(r.format).toBe("pdf");
    expect(r.parts).toBe(2);
    expect(r.text).toStartWith("## Page 1\n\nQuarterly review\nRevenue grew in the second quarter. Café orders rose — naïve forecasts missed it.");
    expect(r.text).toContain("## Page 2\n\nSecond page: hiring plan for the second office.");
    expect(r.text.indexOf("## Page 1")).toBeLessThan(r.text.indexOf("## Page 2"));
  });

  it("reads Word paragraphs and table rows", async () => {
    const r = ok(await extractText(fixture("quarterly.docx"), "quarterly.docx"));
    expect(r.format).toBe("docx");
    expect(r.parts).toBe(1);
    expect(r.text).toContain("Quarterly review\nRevenue grew in the second quarter. Café orders rose");
    expect(r.text).toMatch(/North\s*\t42/);
    expect(r.text).toContain("Second page: hiring plan for the second office.");
  });

  // Value: protects=a Word or PowerPoint text appears once and where it is now; fails_when=the old place of a tracked move
  // or the second copy of a text box is read too, or a text box kept only in its older form is dropped.
  it("reads a tracked move and a text box once", async () => {
    const box = (text: string) => `<w:txbxContent><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:txbxContent>`;
    const body = docxBody(
      `<w:p><w:pPr><w:rPr><w:moveFrom w:id="9"/></w:rPr></w:pPr><w:moveFrom w:id="1"><w:r><w:t>Penalty is 5 percent.</w:t></w:r></w:moveFrom></w:p>`
      + `<w:p><w:r><w:t>Middle.</w:t></w:r><w:ins w:id="3"><w:r><w:t> Added.</w:t></w:r></w:ins></w:p>`
      + `<w:p><w:moveTo w:id="2"><w:r><w:t>Penalty is 5 percent.</w:t></w:r></w:moveTo></w:p>`
      + `<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><wp:posOffset>123</wp:posOffset>${box("Box text")}</mc:Choice><mc:Fallback>${box("Box text")}</mc:Fallback></mc:AlternateContent></w:r></w:p>`
      + `<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><wp:posOffset>123</wp:posOffset></mc:Choice><mc:Fallback>${box("Old box")}</mc:Fallback></mc:AlternateContent></w:r></w:p>`
      + `<w:p><w:r><w:t>End.</w:t></w:r></w:p>`,
    );
    const lines = ok(await extractText(zip({ "word/document.xml": body }), "a.docx")).text.split("\n").filter((l) => l !== "");
    expect(lines).toEqual(["Middle. Added.", "Penalty is 5 percent.", "Box text", "Old box", "End."]);

    const slide = `<p:sld><mc:AlternateContent><mc:Choice Requires="a14"><a:p><a:r><a:t>Formula</a:t></a:r></a:p></mc:Choice><mc:Fallback><a:p><a:r><a:t>Formula</a:t></a:r></a:p></mc:Fallback></mc:AlternateContent></p:sld>`;
    const deck = zip({
      "ppt/presentation.xml": `<p:presentation xmlns:r="r"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": `<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>`,
      "ppt/slides/slide1.xml": slide,
    });
    expect(ok(await extractText(deck, "a.pptx")).text).toBe("## Slide 1\n\nFormula");
  });

  it("reads each Excel sheet under `## Sheet: <name>`, one row per line", async () => {
    const r = ok(await extractText(fixture("sheets.xlsx"), "sheets.xlsx"));
    expect(r.format).toBe("xlsx");
    expect(r.parts).toBe(2);
    expect(r.text).toBe("## Sheet: Q1\n\nProduct\tUnits\nWidget\t17\n\n## Sheet: Q2\n\nGadget\t23.5");
  });

  it("reads each PowerPoint slide under `## Slide <n>`", async () => {
    const r = ok(await extractText(fixture("slides.pptx"), "slides.pptx"));
    expect(r.format).toBe("pptx");
    expect(r.parts).toBe(2);
    expect(r.text).toBe("## Slide 1\n\nRoadmap kickoff\nShip the folder source first\n\n## Slide 2\n\nRisks and owners");
  });

  it("reads OpenDocument text, sheets and slides", async () => {
    const odt = ok(await extractText(fixture("quarterly.odt"), "quarterly.odt"));
    expect(odt.format).toBe("odt");
    expect(odt.text).toContain("Revenue grew in the second quarter.");
    expect(odt.text).toContain("North\t42");

    const ods = ok(await extractText(fixture("sheets.ods"), "sheets.ods"));
    expect(ods.format).toBe("ods");
    expect(ods.text).toBe("## Sheet: Q1\n\nProduct\tUnits\nWidget\t17\n\n## Sheet: Q2\n\nGadget\t23.5");

    const odp = ok(await extractText(fixture("slides.odp"), "slides.odp"));
    expect(odp.format).toBe("odp");
    expect(odp.text).toBe("## Slide 1\n\nRoadmap kickoff\nShip the folder source first\n\n## Slide 2\n\nRisks and owners");
  });

  it("ends a \\u fallback skip at the close of its group", async () => {
    const r = ok(await extractText(new TextEncoder().encode("{\\rtf1 {\\u8364}abc}"), "euro.rtf"));
    expect(r.text).toBe("\u20ACabc");
  });

  it("reads RTF, decoding its escapes", async () => {
    const r = ok(await extractText(fixture("quarterly.rtf"), "quarterly.rtf"));
    expect(r.format).toBe("rtf");
    expect(r.text).toContain("Café orders rose — naïve forecasts missed it.");
    expect(r.text).toContain("North\t42");
    expect(r.text).not.toContain("\\");
  });

  it("reads HTML without its scripts and styles", async () => {
    const html = "<html><head><style>p{color:red}</style><script>if (a < b) alert(1)</script></head>"
      + "<body><h2>Plan &amp; scope</h2><p>First&nbsp;step</p><ul><li>one</li></ul></body></html>";
    const r = ok(await extractText(new TextEncoder().encode(html), "page.html"));
    expect(r.format).toBe("html");
    expect(r.text).toBe("## Plan & scope\n\nFirst step\n\n- one");
  });

  it("reads CSV and plain text as they are", async () => {
    const csv = ok(await extractText(new TextEncoder().encode("a,b\n1,2\n"), "t.csv"));
    expect([csv.format, csv.text]).toEqual(["csv", "a,b\n1,2"]);
    const md = ok(await extractText(new TextEncoder().encode("# Note\n\nbody\n"), "n.md"));
    expect([md.format, md.text]).toEqual(["text", "# Note\n\nbody"]);
  });

  it("goes by the bytes, not the file name", async () => {
    expect(ok(await extractText(fixture("quarterly.docx"), "renamed.bin")).format).toBe("docx");
    expect(ok(await extractText(fixture("quarterly.pdf"), "report.txt")).format).toBe("pdf");
  });
});

describe("extractText refusals", () => {
  it("refuses a password-protected PDF", async () => {
    const r = failed(await extractText(fixture("quarterly-locked.pdf"), "locked.pdf"));
    expect(r.code).toBe("encrypted");
    expect(r.reason).toContain("password");
  });

  it("refuses a password-protected Office file (an OLE container holding the encrypted package)", async () => {
    const locked = makeCfb({ EncryptionInfo: new Uint8Array(64), EncryptedPackage: new Uint8Array(5000) });
    expect(failed(await extractText(locked, "locked.xlsx")).code).toBe("encrypted");
  });

  // Value: protects=a damaged file is reported as damaged; fails_when=any unreadable OLE container under an OOXML
  // name is called password-protected, which tells the owner the wrong thing and skips it for good.
  it("refuses a damaged OLE container under an OOXML name as damaged, not encrypted", async () => {
    const cfb = new Uint8Array([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1, ...Array.from({ length: 504 }, () => 0)]);
    expect(failed(await extractText(cfb, "locked.xlsx")).code).toBe("corrupt");
    // The package stream alone, without its encryption info, is no encrypted package.
    expect(failed(await extractText(makeCfb({ EncryptedPackage: new Uint8Array(5000) }), "odd.docx")).code).not.toBe("encrypted");
  });

  it("refuses a damaged file with a reason instead of throwing", async () => {
    const docx = fixture("quarterly.docx");
    const cut = failed(await extractText(docx.subarray(0, docx.length - 200), "quarterly.docx"));
    expect(cut.code).toBe("corrupt");
    expect(cut.reason).toContain("damaged");

    const pdf = failed(await extractText(new TextEncoder().encode("%PDF-1.7\nnot really a pdf"), "broken.pdf"));
    expect(pdf.code).toBe("corrupt");
  });

  it("refuses a file over the input cap", async () => {
    const r = failed(await extractText(fixture("quarterly.pdf"), "quarterly.pdf", { maxBytes: 1024 }));
    expect(r.code).toBe("oversize");
    expect(r.reason).toContain("1024-byte");
  });

  it("refuses an archive part that unpacks past the cap (deflate bomb)", () => {
    const bomb = ZipArchive.open(zip({ "word/document.xml": new Uint8Array(4 * 1024 * 1024) }));
    expect(() => bomb.read("word/document.xml", 64 * 1024)).toThrow(/unpacks past 65536 bytes/);
  });

  it("refuses an archive whose entries share one stretch of data (overlapping zip bomb)", () => {
    const bytes = zip({ "word/document.xml": "a", "word/other.xml": "b" });
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const directory = view.getUint32(bytes.length - 22 + 16, true);
    const second = directory + 46 + view.getUint16(directory + 28, true);
    view.setUint32(second + 42, 0, true);
    expect(() => ZipArchive.open(bytes)).toThrow(/entries overlap/);
  });

  it("holds all parts of one archive to a shared unpacked-bytes budget", () => {
    const archive = ZipArchive.open(zip({ a: new Uint8Array(40_000), b: new Uint8Array(40_000) }), 64_000);
    expect(archive.read("a", 50_000)?.length).toBe(40_000);
    expect(() => archive.read("b", 50_000)).toThrow(/the archive unpacks past 64000 bytes/);
  });

  it("refuses binaries it does not read, and a PDF with no text layer", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13]);
    expect(failed(await extractText(png, "shot.png")).code).toBe("unsupported");
    expect(failed(await extractText(zip({ "a.class": "x" }), "lib.jar")).code).toBe("unsupported");
    expect(failed(await extractText(zip({ "word/document.xml": docxBody("") }), "empty.docx")).code).toBe("empty");
    // Page headings alone are not text; a blank page before one with text keeps its number.
    expect(failed(await extractText(textPdf(["", ""]), "scan.pdf")).code).toBe("empty");
    expect(ok(await extractText(textPdf(["", "Signed copy"]), "mixed.pdf")).text).toBe("## Page 1\n\n## Page 2\n\nSigned copy");
  });
});

describe("extractText caps", () => {
  it("cuts text at the character cap and says so", async () => {
    const r = ok(await extractText(fixture("quarterly.docx"), "q.docx", { maxChars: 20 }));
    expect(r.truncated).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(20);
  });

  // Value: protects=a reader that stops right at the cap still says that the text was cut, so it cannot replace a longer
  // page; fails_when=only text pushed past the cap counts (RTF goes in letter by letter and never passes it).
  it("says so also when the reader stopped right at the cap", async () => {
    const r = ok(await extractText(Buffer.from(`{\\rtf1 ${"a".repeat(900)}}`), "long.rtf", { maxChars: 400 }));
    expect([r.text.length, r.truncated]).toEqual([400, true]);
  });

  it("stops at the part cap", async () => {
    const r = ok(await extractText(fixture("quarterly.pdf"), "q.pdf", { maxParts: 1 }));
    expect([r.parts, r.truncated]).toEqual([1, true]);
    expect(r.text).not.toContain("## Page 2");
  });

  // Value: protects=a PDF whose text starts past the page cap is told apart from a scan and is read again once the cap
  // is raised; fails_when=an unread rest counts as "no text layer", or the refusal does not name its caps.
  it("tells a cut-off beginning without text from a file without text", async () => {
    const pdf = textPdf(["", "", "Signed copy"]);
    const r = failed(await extractText(pdf, "long.pdf", { maxParts: 2 }));
    expect(r.code).toBe("cut_short");
    const caps = { ...extractLimitsFromEnv({}), maxParts: 2 };
    expect(refusalIsStale(r.code, r.reason, caps)).toBe(false);
    expect(refusalIsStale(r.code, r.reason, { ...caps, maxParts: 3 })).toBe(true);
    expect(failed(await extractText(textPdf(["", ""]), "scan.pdf", { maxParts: 2 })).code).toBe("empty");
  });

  // Value: protects=the character budget goes to a PDF's text before the headings of its blank pages;
  // fails_when=the headings are written first and use it up.
  it("spends the character cap on text before blank pages' headings", async () => {
    const r = ok(await extractText(textPdf(["", "", "", "Signed copy"]), "mixed.pdf", { maxChars: 40 }));
    expect(r.text).toEndWith("## Page 4\n\nSigned copy");
    expect(r.truncated).toBe(true);
  });

  it("caps rows per sheet, not per workbook", async () => {
    for (const name of ["sheets.xlsx", "sheets.ods"]) {
      const r = ok(await extractText(fixture(name), name, { maxRows: 1 }));
      expect(r.truncated).toBe(true);
      expect(r.text).toBe("## Sheet: Q1\n\nProduct\tUnits\n\n## Sheet: Q2\n\nGadget\t23.5");
    }
  });

  it("stops at the deadline", () => {
    const budget = new TextBudget({ ...extractLimitsFromEnv({}), timeoutMs: 5 }, Date.now() - 1_000);
    expect(() => budget.checkTime()).toThrow(/ran past 5 ms/);
  });

  it("keeps a row inside the character cap when thousands of cells repeat one long shared string", async () => {
    // 16,384 references to a 200,000-character string would join a 3.2-billion-character row.
    const r = ok(await extractText(xlsxRepeating("a".repeat(200_000), 16_384), "wide.xlsx"));
    expect(r.truncated).toBe(true);
    expect(r.text).toStartWith("## Sheet: S\n\naaaa");
    expect(r.text.length).toBeLessThanOrEqual(2_000_000);
  });

  it("keeps an OpenDocument row inside the character cap when a long cell repeats across columns", async () => {
    const ods = zip({
      "mimetype": "application/vnd.oasis.opendocument.spreadsheet",
      "content.xml": `<office:document-content><office:body><office:spreadsheet><table:table table:name="S"><table:table-row>`
        + `<table:table-cell table:number-columns-repeated="256"><text:p>${"a".repeat(9_000_000)}</text:p></table:table-cell>`
        + `</table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`,
    });
    const r = ok(await extractText(ods, "wide.ods"));
    expect(r.truncated).toBe(true);
    expect(r.text).toStartWith("## Sheet: S\n\naaaa");
    expect(r.text.length).toBeLessThanOrEqual(2_000_000);
  });

  it("reads its caps from the environment and ignores malformed values", () => {
    const limits = extractLimitsFromEnv({ MEMRAIN_FILE_EXTRACT_MAX_PARTS: "7", MEMRAIN_FILE_EXTRACT_MAX_ROWS: "lots" });
    expect(limits.maxParts).toBe(7);
    expect(limits.maxRows).toBe(5_000);
  });
});

describe("extractText isolation", () => {
  it("kills a PDF that swells memory past the cap, and the caller's event loop keeps turning", async () => {
    const pdf = await inflatingPdf(200);
    const gaps = eventLoopGaps();
    const r = failed(await extractText(pdf, "swell.pdf", { maxMemoryMb: 128 }));
    expect(r.code).toBe("oversize");
    expect(gaps.stop()).toBeLessThan(250);
  });

  it("kills a PDF that runs past the deadline", async () => {
    const pdf = await inflatingPdf(200);
    const started = Date.now();
    const r = failed(await extractText(pdf, "slow.pdf", { timeoutMs: 400, maxMemoryMb: 4096 }));
    expect(r.code).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(1_400);
  });
});

describe("documentFormat", () => {
  it("names the formats that need converting and nothing else", () => {
    expect(documentFormat(fixture("quarterly.pdf"), "x")).toBe("pdf");
    expect(documentFormat(fixture("sheets.ods"), "x")).toBe("ods");
    expect(documentFormat(fixture("quarterly.rtf"), "x.rtf")).toBe("rtf");
    expect(documentFormat(new TextEncoder().encode("<p>hi</p>"), "x.html")).toBeNull();
    expect(documentFormat(new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0, 0]), "x.png")).toBeNull();
    // A damaged package is still named by its extension, so the caller can report why.
    expect(documentFormat(new Uint8Array([0x50, 0x4B, 0x03, 0x04, 1, 2, 3]), "broken.docx")).toBe("docx");
  });
});
