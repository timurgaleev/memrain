/**
 * Resumable fact extraction (facts_window_reads / facts_page_cuts, mig 230).
 *
 * A window the extractor read cleanly is remembered by what it sent the model,
 * so a rerun never pays for it again: a run the cap cut mid-page resumes at the
 * first unread window, and an edit outside the read text costs no call.
 *
 * Value: protects=a capped run's finished windows are never paid for twice and the
 * unread tail is still read; fails_when=the backfill restarts the page from window 1,
 * or on-write facts from the cut run hide the tail for good; why_new=facts_backfill.test.ts
 * covers whole-page watermarks only; seam=none
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { putPage } from "../src/core/pages.ts";
import { conversationFactsBackfillPhase } from "../src/core/cycle/conversation-facts-backfill.ts";
import { extractFactsForPage } from "../src/core/facts-extract.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";

let tmp: string;
let storage: Storage;
const saved = process.env["MEMRAIN_FACTS_MAX_WINDOWS"];

beforeEach(async () => {
  delete process.env["MEMRAIN_FACTS_MAX_WINDOWS"];
  tmp = mkdtempSync(join(tmpdir(), "memrain-resume-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});
afterEach(async () => {
  if (saved === undefined) delete process.env["MEMRAIN_FACTS_MAX_WINDOWS"];
  else process.env["MEMRAIN_FACTS_MAX_WINDOWS"] = saved;
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

/** ~30K chars: three 12K windows at the paragraph cut. */
const LONG = Array.from({ length: 60 }, (_, i) => `Paragraph ${i}: ${"word ".repeat(100)}`).join("\n\n");

/** A ledger of every paid call: which paragraphs each one was sent. */
function ledger(usage = { inputTokens: 3000, outputTokens: 1500 }): { fn: SonnetFn; calls: string[][] } {
  const calls: string[][] = [];
  const fn: SonnetFn = async (input) => {
    const paras = [...input.user.matchAll(/Paragraph (\d+):/g)].map((m) => m[1]!);
    calls.push(paras);
    return {
      text: JSON.stringify({ facts: [{ fact: `Claim from paragraph ${paras[0]}.`, kind: "fact", entity: "people/alice-example" }] }),
      modelId: "eu.anthropic.claude-sonnet-4-6-v1:0",
      usage,
    };
  };
  return { fn, calls };
}

describe("a capped run, then a rerun", () => {
  it("pays once per window: the rerun reads only the windows the cap left", async () => {
    process.env["MEMRAIN_FACTS_MAX_WINDOWS"] = "3";
    await putPage(storage, { slug: "notes/long", type: "note", markdown_body: LONG });
    const m = ledger();

    // Room for one worst-case window, not two.
    const first = await conversationFactsBackfillPhase(storage, { sonnetFn: m.fn, maxBudgetUsd: 0.07 });
    expect(m.calls.length).toBe(1);
    expect(m.calls[0]![0]).toBe("0");
    expect(first.factsWritten).toBe(1);

    const second = await conversationFactsBackfillPhase(storage, { sonnetFn: m.fn, maxBudgetUsd: 5 });
    expect(second.pagesProcessed).toBe(1);
    // Windows 2 and 3 only: window 1 is never sent again.
    expect(m.calls.length).toBe(3);
    expect(m.calls.slice(1).some((paras) => paras.includes("0"))).toBe(false);
    expect(m.calls.flat()).toContain("59");

    const third = await conversationFactsBackfillPhase(storage, { sonnetFn: m.fn, maxBudgetUsd: 5 });
    expect(third.pagesConsidered).toBe(0);
    expect(m.calls.length).toBe(3);
  });

  it("an on-write run the cap cut is finished by the backfill, not hidden by its own facts", async () => {
    process.env["MEMRAIN_FACTS_MAX_WINDOWS"] = "3";
    await putPage(storage, { slug: "notes/long", type: "note", markdown_body: LONG });
    const m = ledger();
    const cut = await extractFactsForPage(storage, { slug: "notes/long", type: "note", body: LONG, sonnetFn: m.fn, maxBudgetUsd: 0.07 });
    expect(cut.absorbed).toBe("budget_exhausted");
    expect(m.calls.length).toBe(1);

    await conversationFactsBackfillPhase(storage, { sonnetFn: m.fn, maxBudgetUsd: 5 });
    expect(m.calls.length).toBe(3);
    expect(m.calls.slice(1).some((paras) => paras.includes("0"))).toBe(false);
  });
});

describe("a cut that a later write does not clear", () => {
  it("an append to a cut page, read on write, still leaves the unread tail to the backfill", async () => {
    process.env["MEMRAIN_FACTS_MAX_WINDOWS"] = "3";
    await putPage(storage, { slug: "notes/long", type: "note", markdown_body: LONG });
    const m = ledger();
    await extractFactsForPage(storage, { slug: "notes/long", type: "note", body: LONG, sonnetFn: m.fn, maxBudgetUsd: 0.07 });
    expect(m.calls.length).toBe(1);

    // The page grows; on write only the appended text is read.
    const grown = `${LONG}\n\nParagraph 60: a late appendix.`;
    const put = await putPage(storage, { slug: "notes/long", type: "note", markdown_body: grown });
    await extractFactsForPage(storage, {
      slug: "notes/long", type: "note", body: "Paragraph 60: a late appendix.", expectedContentHash: put.content_hash, sonnetFn: m.fn,
    });
    expect(m.calls.length).toBe(2);

    // The backfill still reads what the cut left, and not window 1 again.
    await conversationFactsBackfillPhase(storage, { sonnetFn: m.fn, maxBudgetUsd: 5 });
    expect(m.calls.slice(2).some((paras) => paras.includes("0"))).toBe(false);
    expect(m.calls.slice(2).flat()).toContain("59");
    const cut = await storage.engine().query<{ n: number }>("SELECT count(*)::int AS n FROM facts_page_cuts");
    expect(cut.rows[0]!.n).toBe(0);
  });
});

describe("a cut on a body the backfill already watermarked", () => {
  it("is still finished: the cut outranks the watermark", async () => {
    process.env["MEMRAIN_FACTS_MAX_WINDOWS"] = "3";
    await putPage(storage, { slug: "notes/long", type: "note", markdown_body: LONG });
    const m = ledger();
    await conversationFactsBackfillPhase(storage, { sonnetFn: m.fn, maxBudgetUsd: 5, modelId: "eu.anthropic.claude-sonnet-4-6" });
    expect(m.calls.length).toBe(3);

    // Another model reads the same body on demand and the cap stops it.
    await extractFactsForPage(storage, { slug: "notes/long", type: "note", body: LONG, sonnetFn: m.fn, maxBudgetUsd: 0.07, modelId: "eu.anthropic.claude-sonnet-5-5" });
    expect(m.calls.length).toBe(4);

    await conversationFactsBackfillPhase(storage, { sonnetFn: m.fn, maxBudgetUsd: 5, modelId: "eu.anthropic.claude-sonnet-5-5" });
    expect(m.calls.length).toBe(6);
    expect(m.calls.slice(4).some((paras) => paras.includes("0"))).toBe(false);
    const third = await conversationFactsBackfillPhase(storage, { sonnetFn: m.fn, maxBudgetUsd: 5, modelId: "eu.anthropic.claude-sonnet-5-5" });
    expect(third.pagesConsidered).toBe(0);
  });
});

describe("a cut after an unreadable answer", () => {
  it("is still marked, so the facts of the windows read do not hide the rest", async () => {
    process.env["MEMRAIN_FACTS_MAX_WINDOWS"] = "3";
    await putPage(storage, { slug: "notes/long", type: "note", markdown_body: LONG });
    const m = ledger();
    let n = 0;
    const firstUnreadable: SonnetFn = async (input) => {
      n += 1;
      const r = await m.fn(input);
      return n === 1 ? { ...r, text: "Sorry, nothing here." } : r;
    };
    // Room for two worst-case windows, not three.
    const r = await extractFactsForPage(storage, { slug: "notes/long", type: "note", body: LONG, sonnetFn: firstUnreadable, maxBudgetUsd: 0.11 });
    expect(m.calls.length).toBe(2);
    expect(r.absorbed).toBe("parse_failure");
    expect(r.factsWritten).toBe(1);
    const cut = await storage.engine().query<{ n: number }>("SELECT count(*)::int AS n FROM facts_page_cuts");
    expect(cut.rows[0]!.n).toBe(1);
  });
});

describe("an edit after a clean read", () => {
  it("outside the read window costs no call", async () => {
    await putPage(storage, { slug: "notes/long", type: "note", markdown_body: LONG });
    const m = ledger({ inputTokens: 100, outputTokens: 20 });
    await conversationFactsBackfillPhase(storage, { sonnetFn: m.fn });
    expect(m.calls.length).toBe(1);

    // The default reads the first 12K characters; this edit lands past them.
    await putPage(storage, { slug: "notes/long", type: "note", markdown_body: `${LONG}\n\nA late footnote.` });
    const second = await conversationFactsBackfillPhase(storage, { sonnetFn: m.fn });
    expect(second.pagesProcessed).toBe(1);
    expect(m.calls.length).toBe(1);
    expect(second.spentUsd).toBe(0);

    // Watermarked on the new body: the next run does not even pick it.
    const third = await conversationFactsBackfillPhase(storage, { sonnetFn: m.fn });
    expect(third.pagesConsidered).toBe(0);
  });

  it("inside the read window is read again", async () => {
    await putPage(storage, { slug: "notes/long", type: "note", markdown_body: LONG });
    const m = ledger({ inputTokens: 100, outputTokens: 20 });
    await conversationFactsBackfillPhase(storage, { sonnetFn: m.fn });
    await putPage(storage, { slug: "notes/long", type: "note", markdown_body: `A new opening line.\n\n${LONG}` });
    await conversationFactsBackfillPhase(storage, { sonnetFn: m.fn });
    expect(m.calls.length).toBe(2);
    // The old body's key is dropped: one row per window of the current body.
    const memo = await storage.engine().query<{ n: number }>("SELECT count(*)::int AS n FROM facts_window_reads");
    expect(memo.rows[0]!.n).toBe(1);
  });

  it("a hard-deleted page takes its memo with it", async () => {
    await putPage(storage, { slug: "notes/long", type: "note", markdown_body: LONG });
    const m = ledger({ inputTokens: 100, outputTokens: 20 });
    await conversationFactsBackfillPhase(storage, { sonnetFn: m.fn });
    const before = await storage.engine().query<{ n: number }>("SELECT count(*)::int AS n FROM facts_window_reads");
    expect(before.rows[0]!.n).toBe(1);
    await storage.engine().query("DELETE FROM pages WHERE slug = 'notes/long'");
    const after = await storage.engine().query<{ n: number }>("SELECT count(*)::int AS n FROM facts_window_reads");
    expect(after.rows[0]!.n).toBe(0);
  });
});
