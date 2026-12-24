/**
 * The admin SPA's pure helpers for settings that live on their objects: a
 * connector account's fact extraction (cap as typed, the on/off line, the
 * price preview) and a source flag's who-gains/who-loses preview. No DOM.
 *
 * Value: protects=the owner sees what is on, what it can cost at most, and who gains or loses a source before saving;
 * fails_when=a cap the server refuses is posted, an off account reads as on, the monthly ceiling is wrong, or a preview
 * that changes nobody's access (or could not be worked out) reads as a change; why_new=the controls are new; seam=none.
 */
import { describe, expect, it } from "bun:test";
import { factsLine, factsPreviewLines, parseFactsCap } from "../admin/src/lib/automation.ts";
import { readerChangeText } from "../admin/src/lib/access.ts";

describe("fact extraction on an account card", () => {
  it("reads a typed cap the way the server validates it", () => {
    expect(parseFactsCap("0.50")).toBe(0.5);
    expect(parseFactsCap(" 20 ")).toBe(20);
    expect(parseFactsCap("0.1234")).toBe(0.1234);
    for (const bad of ["", "0", "0.00", "20.01", "-1", "0.12345", "1e1", "abc"]) expect(typeof parseFactsCap(bad)).toBe("string");
  });

  it("says plainly whether it is on and what it can spend", () => {
    expect(factsLine({ services: ["gmail"], facts_extraction: true, facts_cap_usd_daily: 0.5 })).toEqual({ on: true, text: "On · up to $0.50 a day" });
    expect(factsLine({ services: ["gmail"], facts_extraction: false, facts_cap_usd_daily: 0.5 })).toEqual({ on: false, text: "Off" });
    expect(factsLine({ services: ["gmail"] })).toEqual({ on: false, text: "Off" });
    // A switch left on where facts cannot be read is never "On", with the server's reason or, from an older one, by service.
    const files = { services: ["drive"], facts_extraction: true, facts_cap_usd_daily: 0.5 };
    expect(factsLine({ ...files, facts_unavailable: "reading facts is not available for files yet" })).toEqual({ on: false, text: "Not available for files yet" });
    expect(factsLine(files)).toEqual({ on: false, text: "Not available for files yet" });
    expect(factsLine({ services: ["outlook_calendar"], facts_extraction: true, facts_unavailable: "calendar accounts carry no narrated claims" })).toEqual({ on: false, text: "Not available" });
  });

  it("prices a full pass and the most a cap can spend in a month", () => {
    const est = { eligible_pages: 1200, est_usd_typical: 1.5, est_usd_worst: 9, model: "haiku", pages_per_day_last7: 40.5 };
    expect(factsPreviewLines(est, 0.5)).toEqual([
      "1,200 pages waiting. Reading them all once costs about $1.50 (at worst $9.00) on haiku.",
      "About 40.5 new pages arrive a day.",
      "At $0.50 a day it spends at most $15.00 a month and reads the backlog in about 3 days.",
    ]);
    expect(factsPreviewLines({ ...est, eligible_pages: 0, est_usd_typical: 0, est_usd_worst: 0, pages_per_day_last7: 0 }, null)).toEqual([
      "No pages waiting.",
      "No new pages arrived in the last 7 days.",
    ]);
  });
});

describe("source flag preview", () => {
  const ref = (name: string) => ({ kind: "token" as const, id: name, name });
  it("names who starts and stops reading, and says when nothing changes", () => {
    expect(readerChangeText({ known: true, unchanged: false, gain: [ref("agent")], lose: [] })).toEqual(["Starts reading it: agent."]);
    expect(readerChangeText({ known: true, unchanged: false, gain: [], lose: [ref("laptop"), ref("work")] })).toEqual(["Stops reading it: laptop, work."]);
    expect(readerChangeText({ known: true, unchanged: false, gain: [], lose: [] })).toEqual(["No key or app starts or stops reading it."]);
    expect(readerChangeText({ known: true, unchanged: true, gain: [], lose: [] })).toEqual(["It is already set this way; nothing changes."]);
    expect(readerChangeText({ known: false, unchanged: false, gain: [], lose: [] })).toEqual(["Who reads it could not be worked out on this database; check Credentials after saving."]);
  });
});
