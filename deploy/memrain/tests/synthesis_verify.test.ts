/**
 * The deterministic check a synthesis passes before it is stored.
 *
 * Value: protects=a saved synthesis never points at a source the run did not read and never keeps a relative date
 * that changes meaning as the page ages; fails_when=an inline [ref] of a citation think dropped reaches the page, a
 * wikilink or markdown link is mangled, an invented inline [ref] absent from the citation array is stored, or "last week" is stored without the day it was written.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { getPage } from "../src/core/pages.ts";
import { removeUnreadCitations, verifySynthesisText } from "../src/core/synthesis/synthesis-verify.ts";
import { anchorRelativeDates } from "../src/core/llm/date-grounding.ts";
import { persistThinkSynthesis } from "../src/core/synthesis/think-persist.ts";
import type { ThinkResult } from "../src/core/synthesis/think.ts";

describe("synthesis text check", () => {
  it("removes inline citations naming nothing the run read, keeps read ones, links and plain brackets", () => {
    const r = removeUnreadCitations(
      "Alpha [notes/a.md] and [a.md], beta [made/up.md], gamma [ghost.pdf]. See [[made/up.md]], [made/up.md](x), [sic] and [2026-03-01].",
      { pageRefs: ["notes/a.md"], takeRefs: [] },
    );
    expect(r.text).toBe("Alpha [notes/a.md] and [a.md], beta, gamma. See [[made/up.md]], [made/up.md](x), [sic] and [2026-03-01].");
    expect(r.removed).toBe(2);
  });

  it("agrees with citation validation: a #row page ref and a take-key prefix of 8+ resolve, invented ones go", () => {
    const read = { pageRefs: ["notes/plan.md"], takeRefs: ["0123456789abcdef0123456789abcdef"] };
    const r = removeUnreadCitations("See [notes/plan.md#row-3], [plan.md#2], [01234567], [0123456789ab], [deadbeef00] and [fedcba98765].", read);
    expect(r.text).toBe("See [notes/plan.md#row-3], [plan.md#2], [01234567], [0123456789ab], and.");
    expect(r.removed).toBe(2);
  });

  it("removes every one of several unread markers side by side, and leaves dates, n/a and prose in brackets", () => {
    const none = { pageRefs: ["page://notes/a"], takeRefs: [] };
    expect(removeUnreadCitations("Plan [ghost/a][ghost/b].", none)).toEqual({ text: "Plan.", removed: 2 });
    expect(removeUnreadCitations("Plan [ghost/a][page://notes/a] [page://made/up page].", none)).toEqual({ text: "Plan[page://notes/a].", removed: 2 });
    const kept = "On [2026/03/01], cost [n/a], [and/or] [24/7], [yes and/or no].\n  - nested  item";
    expect(removeUnreadCitations(kept, none)).toEqual({ text: kept, removed: 0 });
  });

  it("anchors relative dates once, leaves anchored and absolute ones", () => {
    const r = anchorRelativeDates("Shipped last week, reviewed yesterday (2026-03-08), due 2026-04-01.", "2026-03-09");
    expect(r.text).toBe("Shipped last week (as of 2026-03-09), reviewed yesterday (2026-03-08), due 2026-04-01.");
    expect(r.anchored).toBe(1);
    expect(anchorRelativeDates("last week", "2026-02-30")).toEqual({ text: "last week", anchored: 0 });
  });

  it("does both in one pass", () => {
    const r = verifySynthesisText("Moved recently [ghost.md].", { pageRefs: [], takeRefs: [], writtenOn: "2026-05-01" });
    expect(r).toEqual({ text: "Moved recently (as of 2026-05-01).", citationsRemoved: 1, datesAnchored: 1 });
  });
});

describe("persistThinkSynthesis applies the check", () => {
  let tmp: string;
  let storage: Storage;
  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "memrain-synth-verify-"));
    storage = new Storage({ dbPath: join(tmp, "db") });
    await storage.init();
  });
  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("stores the checked answer and gaps, and says what it changed", async () => {
    const result = {
      ran: true, synthesisStatus: "ok", pagesGathered: 1, takesGathered: 0, spentUsd: 0, modelId: "m", budgetExhausted: false,
      // invented.md was dropped from the citation array; prose/only.md never was in it: both name nothing read.
      synthesis: { answer: "Ana joined last month [notes/ana.md] [invented.md] [prose/only.md].", citations: [{ ref: "notes/ana.md", kind: "page" }], gaps: ["Her role since last year"] },
      droppedCitations: ["invented.md"],
      evidence: { pages: ["notes/ana.md", "notes/team.md"], takes: [], facts: [], events: [] },
      temporal: { reference_date: "2026-06-10", time_zone: "UTC" },
    } as unknown as ThinkResult;
    const r = await persistThinkSynthesis(storage, { question: "When did Ana join?", result, slug: "synthesis/ana" });
    expect(r.warnings).toEqual(["SYNTHESIS_UNRESOLVED_CITATIONS_REMOVED:2", "SYNTHESIS_RELATIVE_DATES_ANCHORED:2"]);
    const body = (await getPage(storage, "synthesis/ana"))!.markdown_body;
    expect(body).toContain("Ana joined last month (as of 2026-06-10) [notes/ana.md].");
    expect(body).not.toContain("invented.md");
    expect(body).not.toContain("prose/only.md");
    expect(body).toContain("Her role since last year (as of 2026-06-10)");
  });
});
