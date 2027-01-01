/**
 * core/file-extract.ts: what a document shows rather than what it stores.
 * Excel dates and percentages (.xlsx and .xls), SmartArt text on slides, and
 * text files saved in an older Windows encoding.
 */
import { describe, expect, it } from "bun:test";
import { extractText } from "../src/core/file-extract.ts";
import { fileText } from "../src/core/folder-files.ts";
import { makeCfb } from "./helpers/cfb.ts";
import { makeZip } from "./helpers/zip.ts";

async function textOf(bytes: Uint8Array, name: string): Promise<string> {
  const r = await extractText(bytes, name);
  if (!r.ok) throw new Error(`${r.code}: ${r.reason}`);
  return r.text;
}

/** Number formats of the cells below, by style index. */
const FORMATS = ["General", "dd\\.mm\\.yyyy", "0%", "yyyy\\-mm\\-dd\\ hh:mm", "h:mm", "#,##0.00\\ \"€\"", "[h]:mm", "0.0%;[Red]-0.0%"];
/** One row: the stored value, its style, what a reader sees. */
const CELLS: Array<[stored: number, style: number, shown: string]> = [
  [46098, 0, "46098"],
  [46098, 1, "2026-03-17"],
  [0.25, 2, "25%"],
  [46098.60416666667, 3, "2026-03-17 14:30"],
  [0.375, 4, "09:00"],
  [1234.5, 5, "1234.5"],
  [1.09375, 6, "26:15"],
  [-0.175, 7, "-17.5%"],
  // The format shows a time and no day, whatever day the number holds.
  [1.5, 4, "12:00"],
  [46098.25, 4, "06:00"],
  [60, 1, "1900-02-29"],
  [59, 1, "1900-02-28"],
];

const xmlText = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

function xlsx(cells: ReadonlyArray<readonly [number, number, string]>, pr = ""): Uint8Array {
  return makeZip({
    "xl/workbook.xml": `<workbook xmlns:r="r">${pr}<sheets><sheet name="S" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="styles.xml"/></Relationships>`,
    "xl/styles.xml": `<styleSheet><numFmts>${FORMATS.map((f, i) => `<numFmt numFmtId="${164 + i}" formatCode="${xmlText(f)}"/>`).join("")}</numFmts>`
      + `<cellStyleXfs><xf numFmtId="9"/></cellStyleXfs><cellXfs>${FORMATS.map((_, i) => `<xf numFmtId="${164 + i}"/>`).join("")}<xf numFmtId="14"/></cellXfs></styleSheet>`,
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1">${cells.map(([v, s]) => `<c s="${s}"><v>${v}</v></c>`).join("")}</row></sheetData></worksheet>`,
  });
}

/** A minimal BIFF8 workbook: the formats, one style each, one sheet with one row of NUMBER records. */
function xls(cells: ReadonlyArray<readonly [number, number, string]>, date1904 = false): Uint8Array {
  const rec = (type: number, data: Uint8Array) => Buffer.concat([Buffer.from(new Uint16Array([type, data.length]).buffer), data]);
  const u16 = (...n: number[]) => Buffer.from(new Uint16Array(n).buffer);
  const bof = (kind: number) => rec(0x0809, u16(0x0600, kind, 0, 0, 0, 0, 0, 0));
  const eof = rec(0x000A, new Uint8Array(0));
  const globals = (offset: number) => Buffer.concat([
    bof(0x0005),
    rec(0x0022, u16(date1904 ? 1 : 0)),
    ...FORMATS.map((f, i) => rec(0x041E, Buffer.concat([u16(164 + i, f.length), Buffer.from([1]), Buffer.from(f, "utf16le")]))),
    ...FORMATS.map((_, i) => rec(0x00E0, Buffer.concat([u16(0, 164 + i), Buffer.alloc(16)]))),
    rec(0x0085, Buffer.concat([Buffer.from(new Uint32Array([offset]).buffer), Buffer.from([0, 0, 1, 0]), Buffer.from("S", "latin1")])),
    eof,
  ]);
  const sheet = Buffer.concat([
    bof(0x0010),
    ...cells.map(([v, s], c) => rec(0x0203, Buffer.concat([u16(0, c, s), Buffer.from(new Float64Array([v]).buffer)]))),
    eof,
  ]);
  return makeCfb({ Workbook: new Uint8Array(Buffer.concat([globals(globals(0).length), sheet])) });
}

describe("Excel numbers with a format", () => {
  const shown = `## Sheet: S\n\n${CELLS.map((c) => c[2]).join("\t")}`;

  it(".xlsx: a date reads as a date and a percentage as a percentage", async () => {
    expect(await textOf(xlsx(CELLS), "a.xlsx")).toBe(shown);
    // A built-in format id, which the file does not spell out.
    expect(await textOf(xlsx([[46098, FORMATS.length, ""]]), "a.xlsx")).toEndWith("2026-03-17");
  });

  it(".xls reads the same", async () => {
    expect(await textOf(xls(CELLS), "a.xls")).toBe(shown);
  });

  it("a workbook that counts from 1904 gives the day Excel shows", async () => {
    const day = [[44636, 1, ""]] as const;
    expect(await textOf(xlsx(day, `<workbookPr date1904="1"/>`), "a.xlsx")).toEndWith("2026-03-17");
    expect(await textOf(xls(day, true), "a.xls")).toEndWith("2026-03-17");
  });

  it("still reads a workbook whose styles are too large to unpack", async () => {
    const cells = `<worksheet><sheetData><row r="1"><c s="1"><v>46098</v></c></row></sheetData></worksheet>`;
    const text = await textOf(makeZip({
      "xl/workbook.xml": `<workbook xmlns:r="r"><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/styles.xml": `<styleSheet>${" ".repeat(5 * 1024 * 1024)}</styleSheet>`,
      "xl/worksheets/sheet1.xml": cells,
    }), "a.xlsx");
    expect(text).toBe("## Sheet: S\n\n46098");
  });

  it("leaves a number alone when its style or format is unknown", async () => {
    expect(await textOf(xlsx([[46098, 99, ""]]), "a.xlsx")).toEndWith("46098");
    expect(await textOf(xls([[46098, 99, ""]]), "a.xls")).toEndWith("46098");
  });
});

describe("SmartArt on a slide", () => {
  const pt = (id: string, text: string | null, type = "") =>
    `<dgm:pt modelId="${id}"${type ? ` type="${type}"` : ""}>${text === null ? "" : `<dgm:t><a:p><a:r><a:t>${text}</a:t></a:r></a:p></dgm:t>`}</dgm:pt>`;
  const cxn = (from: string, to: string, order: number, type = "") => `<dgm:cxn modelId="c${from}${to}" srcId="${from}" destId="${to}" srcOrd="${order}"${type ? ` type="${type}"` : ""}/>`;
  const deck = (data: string) => makeZip({
    "ppt/presentation.xml": `<p:presentation xmlns:r="r"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": `<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>`,
    "ppt/slides/slide1.xml": `<p:sld><p:txBody><a:p><a:r><a:t>Who does what</a:t></a:r></a:p></p:txBody>`
      + `<p:graphicFrame><a:graphicData><dgm:relIds r:dm="rId7" r:lo="rId8"/></a:graphicData></p:graphicFrame></p:sld>`,
    "ppt/slides/_rels/slide1.xml.rels": `<Relationships><Relationship Id="rId7" Target="../diagrams/data1.xml"/></Relationships>`,
    "ppt/diagrams/data1.xml": `<dgm:dataModel>${data}</dgm:dataModel>`,
  });

  it("gives an org chart as a nested list, in the order shown", async () => {
    const text = await textOf(deck(
      `<dgm:ptLst>${pt("0", null, "doc")}${pt("1", "Head of Sales")}${pt("3", "South team")}${pt("2", "North team")}${pt("9", "layout only", "pres")}</dgm:ptLst>`
      + `<dgm:cxnLst>${cxn("0", "1", 0)}${cxn("1", "3", 1)}${cxn("1", "2", 0)}${cxn("9", "1", 0, "presOf")}</dgm:cxnLst>`), "a.pptx");
    expect(text).toBe("## Slide 1\n\nWho does what\n- Head of Sales\n  - North team\n  - South team");
  });

  it("reads the same diagram in a Word document", async () => {
    const text = await textOf(makeZip({
      "word/document.xml": `<w:document><w:body><w:p><w:r><w:t>Our process</w:t></w:r></w:p><w:p><w:r><w:drawing><dgm:relIds r:dm="rId7"/></w:drawing></w:r></w:p></w:body></w:document>`,
      "word/_rels/document.xml.rels": `<Relationships><Relationship Id="rId7" Target="diagrams/data1.xml"/></Relationships>`,
      "word/diagrams/data1.xml": `<dgm:dataModel><dgm:ptLst>${pt("1", "Offer")}${pt("2", "Contract")}</dgm:ptLst></dgm:dataModel>`,
    }), "a.docx");
    expect(text).toBe("Our process\n- Offer\n- Contract");
  });

  it("keeps an item no connection reaches, and ends on a loop", async () => {
    const text = await textOf(deck(`<dgm:ptLst>${pt("1", "Plan")}${pt("2", "Do")}${pt("3", "Alone")}</dgm:ptLst><dgm:cxnLst>${cxn("1", "2", 0)}${cxn("2", "1", 0)}</dgm:cxnLst>`), "a.pptx");
    for (const item of ["Plan", "Do", "Alone"]) expect(text.split(item).length).toBe(2);
  });
});

describe("text files in an older Windows encoding", () => {
  const latin = new Uint8Array(Buffer.from("Name;Stadt\nMüller;Köln, Große Straße\n", "latin1"));

  it("reads German letters in .csv and .txt", async () => {
    expect(await textOf(latin, "kunden.csv")).toBe("Name;Stadt\nMüller;Köln, Große Straße");
    const r = await fileText(latin, "kunden.txt");
    expect(r.ok && r.text).toBe("Name;Stadt\nMüller;Köln, Große Straße\n");
  });

  it("reads Cyrillic letters", async () => {
    // "Привет, Анна" in windows-1251.
    const bytes = new Uint8Array([0xCF, 0xF0, 0xE8, 0xE2, 0xE5, 0xF2, 0x2C, 0x20, 0xC0, 0xED, 0xED, 0xE0]);
    expect(await textOf(bytes, "a.csv")).toBe("Привет, Анна");
  });

  it("a UTF-8 file with one damaged byte stays UTF-8", async () => {
    const bytes = new Uint8Array(Buffer.concat([Buffer.from("Müller, Köln "), Buffer.from([0xFF]), Buffer.from(" Straße")]));
    expect(await textOf(bytes, "a.csv")).toBe("Müller, Köln \uFFFD Straße");
  });
});
