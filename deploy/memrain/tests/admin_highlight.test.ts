// The search page marks what was typed, also where folding changes a letter's length.
import { describe, expect, it } from "bun:test";
import { markedParts } from "../admin/src/lib/marked-parts.ts";

const mark = (text: string, query: string) => markedParts(text, query).map((p) => p.hit ? `<mark>${p.text}</mark>` : p.text).join("");

describe("markedParts", () => {
  it("keeps its place after a letter whose lower case is longer", () => {
    expect(mark("İİİ report on rent", "rent")).toBe("İİİ report on <mark>rent</mark>");
  });
  it("marks a name with or without its accents, combining marks included", () => {
    expect(mark("José met Rene", "jose rené")).toBe("<mark>José</mark> met <mark>Rene</mark>");
    expect(mark("Jose\u0301 met", "jose")).toBe("<mark>Jose\u0301</mark> met");
    expect(mark("Große Straße 5", "strasse")).toBe("Große <mark>Straße</mark> 5");
  });
  it("still marks plain words, quoted words and other scripts", () => {
    expect(mark("Rent review, rent due", "\"rent\" due")).toBe("<mark>Rent</mark> review, <mark>rent</mark> <mark>due</mark>");
    expect(mark("Андрей подписал", "андрей")).toBe("<mark>Андрей</mark> подписал");
    expect(mark("nothing here", "zebra")).toBe("nothing here");
  });
});
