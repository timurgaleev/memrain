/**
 * Plain names for the server's work (admin/src/lib/work-names.ts) and the
 * window a background task runs next in (fmtWindow). An id nobody named yet
 * still reads as words, so a new job or tool never shows up blank. No DOM.
 */
import { describe, expect, it } from "bun:test";
import { fmtWindow } from "../admin/src/lib/format.ts";
import { jobErrorText, jobStateName, runOutcome, spenderName, workName } from "../admin/src/lib/work-names.ts";

describe("work names", () => {
  it("names jobs, tools and paid features, with either spelling, and marks the half-price lane", () => {
    expect([workName("page_put"), workName("deep-synth"), workName("deep_synth"), workName("facts_extract:batch")])
      .toEqual(["Save a page", "Think through top topics", "Think through top topics", "Find facts (half price)"]);
  });

  it("shows an id it does not know as words, and never treats an inherited name as known", () => {
    expect([workName("new_kind.of-job"), workName("constructor"), workName("")]).toEqual(["New kind of job", "Constructor", ""]);
  });

  it("says how a run ended, and keeps a message the server already wrote in words", () => {
    expect([runOutcome("already_queued"), runOutcome("2 pages written"), jobStateName("succeeded")]).toEqual(["Already running", "2 pages written", "Done"]);
    expect(jobErrorText("brand_new_code")).toBe("It failed (brand new code).");
  });

  it("names whose spend an id is without showing the id, and keeps an app's own id", () => {
    expect(["memrain_brain", "telegram:member:anna", "memrain_chat_m_anna", "connector:9f", "laptop"].map(spenderName))
      .toEqual(["Background work", "anna: Telegram notes", "anna: questions", "A connected account", "laptop"]);
  });
});

describe("fmtWindow", () => {
  it("shows the next window as a date and time, and anything else as written", () => {
    expect(fmtWindow("2026-11-10T07:00@Europe/Berlin")).toBe("10 Nov, 07:00");
    expect(fmtWindow("soon")).toBe("soon");
  });
});
