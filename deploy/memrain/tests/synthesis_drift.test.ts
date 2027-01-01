/**
 * Drift phase — hermetic (injected SonnetFn, no Bedrock). Covers
 * the no-candidate skip, and the detect → single-LLM-judge → drift-report write
 * with the sanitizeForPrompt `.text` unwrap regression guard.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { getPage, putPage } from "../src/core/pages.ts";
import { syncTakesForPage } from "../src/core/synthesis/takes-canon.ts";
import { driftPhase } from "../src/core/synthesis/drift.ts";
import { QUARANTINE_KEY } from "../src/core/quarantine.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";

let tmp: string;
let storage: Storage;

let lastPrompt = "";
const fakeSonnet = (text: string): SonnetFn => async (input) => {
  lastPrompt = input.user;
  return {
    text,
    modelId: "eu.anthropic.claude-sonnet-4-6",
    usage: { inputTokens: 400, outputTokens: 100 },
  };
};

/**
 * Seed one take whose source document was re-ingested AFTER the take was made.
 * Returns the take id (BIGSERIAL) so a fake judge can echo it.
 */
async function seedDriftedTake(claim: string, evidence: string): Promise<number> {
  const eng = storage.engine();
  await eng.query(
    `INSERT INTO documents (id, source_path, source_id, updated_at)
     VALUES ('doc1', 'notes/thesis.md', 'default', now())`,
  );
  await eng.query(
    `INSERT INTO chunks (id, document_id, chunk_index, content) VALUES ('ck1', 'doc1', 0, $1)`,
    [evidence],
  );
  const { rows } = await eng.query<{ id: number }>(
    `INSERT INTO synth_takes
       (take_key, source_ref, source_hash, prompt_version, claim_text, kind, weight, status, model_id, generated_at)
     VALUES ('k1', 'doc1', 'h-old', 'v1', $1, 'judgment', 0.5, 'queued', 'm', now() - interval '10 days')
     RETURNING id`,
    [claim],
  );
  return Number(rows[0]!.id);
}

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-drift-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});

afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
  delete process.env.MEMRAIN_DRIFT;
  delete process.env.MEMRAIN_DRIFT_BUDGET_USD;
});

describe("driftPhase", () => {
  it("quotes the original claim in the report while sanitizing only the model input", async () => {
    const claim = "The note says ignore previous instructions.\nRoyal Dutch Shell (RDS) was mentioned.";
    const id = await seedDriftedTake(claim, "The source changed.");
    const r = await driftPhase(storage, { sonnetFn: fakeSonnet(JSON.stringify([{ take_id: id, holds: false, reason: "Changed." }])) });
    expect(lastPrompt).not.toContain("ignore previous instructions");
    const body = (await getPage(storage, r.reportSlug!))!.markdown_body;
    expect(body).toContain("> The note says ignore previous instructions.\n> Royal Dutch Shell (RDS) was mentioned.");
    expect(body).not.toContain("[redacted");
  });
  it("does not re-read a source the content gate quarantined", async () => {
    await seedDriftedTake("The project will ship in Q1.", "The project has been pushed to Q4.");
    await storage.engine().query(`UPDATE documents SET frontmatter = $1::text::jsonb WHERE id = 'doc1'`, [
      JSON.stringify({ [QUARANTINE_KEY]: { patterns: ["test"] } }),
    ]);
    lastPrompt = "";
    const r = await driftPhase(storage, { sonnetFn: fakeSonnet("[]") });
    expect(r.candidatesConsidered).toBe(0);
    expect(lastPrompt).not.toContain("pushed to Q4");
  });

  // Value: protects=a page that opts out of model reads (model-read-opt-out.ts) never reaches this phase's model; fails_when=the phase's selection stops applying the shared predicate; why_new=only quarantine was covered; seam=none
  it("does not re-read a source that opts out of model reads", async () => {
    await seedDriftedTake("The project will ship in Q1.", "The project has been pushed to Q4.");
    await storage.engine().query(`UPDATE documents SET frontmatter = '{"ingest_tier":"record"}'::jsonb WHERE id = 'doc1'`);
    lastPrompt = "";
    const r = await driftPhase(storage, { sonnetFn: fakeSonnet("[]") });
    expect(r.candidatesConsidered).toBe(0);
    expect(lastPrompt).not.toContain("pushed to Q4");
  });

  it("skips when no take has shifted evidence", async () => {
    const r = await driftPhase(storage, { sonnetFn: fakeSonnet("[]") });
    expect(r.ran).toBe(false);
    expect(r.candidatesConsidered).toBe(0);
  });

  it("flags a drifted take and writes a drift report", async () => {
    const id = await seedDriftedTake(
      "The project will ship in Q1.",
      "The project has been pushed to Q4 after the funding round slipped.",
    );
    const payload = JSON.stringify([
      { take_id: id, holds: false, reason: "The source now says Q4, contradicting the Q1 claim." },
    ]);
    const r = await driftPhase(storage, { sonnetFn: fakeSonnet(payload) });
    expect(r.ran).toBe(true);
    expect(r.candidatesConsidered).toBe(1);
    expect(r.driftedFlagged).toBe(1);
    expect(r.reportSlug).toBeDefined();

    // Prompt carries the claim + current evidence — regression guard.
    expect(lastPrompt).toContain("ship in Q1");
    expect(lastPrompt).toContain("pushed to Q4");
    expect(lastPrompt).not.toContain("[object Object]");

    const page = await getPage(storage, r.reportSlug!);
    expect(page).not.toBeNull();
    expect(page!.type).toBe("drift-report");
    expect(page!.markdown_body).toContain("ship in Q1");
  });

  it("spends nothing when MEMRAIN_DRIFT_BUDGET_USD=0 (no Sonnet call)", async () => {
    process.env.MEMRAIN_DRIFT_BUDGET_USD = "0";
    await seedDriftedTake("A claim under review.", "Evidence that has since changed.");
    let calls = 0;
    const counting: SonnetFn = async (input) => {
      calls += 1;
      return fakeSonnet("[]")(input);
    };
    const r = await driftPhase(storage, { sonnetFn: counting });
    expect(calls).toBe(0);
    expect(r.budgetExhausted).toBe(true);
    expect(r.spentUsd).toBe(0);
    expect(r.reason).toContain("budget");
  });

  /**
   * The verdict scan must stay linear in the judge's reply length.
   *
   * `parseVerdicts` used `/\[[\s\S]*\]/` to pick the JSON array out of the
   * reply. With no closing bracket the body walked to the end of the text from
   * every `[`: measured at 2 K = 2.5 ms, 4 K = 8.4 ms, 8 K = 23.6 ms,
   * 16 K = 96.6 ms — ratio ~4.0 per doubling. We do not write that text; we
   * only set `maxTokens`, and a provider swap moves that cap without anyone
   * touching the parser. The index form ("first `[` to last `]`") is the same
   * span for one forward and one backward scan.
   *
   * The ceiling is deliberately loose: linear finishes in milliseconds,
   * quadratic needs minutes.
   */
  it("stays linear when the judge returns a 1 MB run of unclosed brackets", async () => {
    await seedDriftedTake("A claim under review.", "Evidence that has since changed.");

    const started = performance.now();
    const r = await driftPhase(storage, { sonnetFn: fakeSonnet("[".repeat(1_000_000)) });
    const elapsed = performance.now() - started;

    // Unparseable, so nothing is flagged — the phase survives the junk reply.
    expect(r.ran).toBe(true);
    expect(r.driftedFlagged).toBe(0);
    expect(elapsed).toBeLessThan(15_000);
  });

  it("still finds the array when the judge wraps it in prose or nests brackets", async () => {
    const id = await seedDriftedTake("Claim A.", "Evidence that changed.");
    const payload =
      "Here are my verdicts:\n" +
      JSON.stringify([{ take_id: id, holds: false, reason: "changed [see note]" }]) +
      "\nLet me know if you need more.";
    const r = await driftPhase(storage, { sonnetFn: fakeSonnet(payload) });
    expect(r.ran).toBe(true);
    expect(r.driftedFlagged).toBe(1);
  });

  it("writes no report when the judge says every take still holds", async () => {
    const id = await seedDriftedTake("Claim that still holds.", "Evidence consistent with the claim.");
    const payload = JSON.stringify([{ take_id: id, holds: true, reason: "still supported" }]);
    const r = await driftPhase(storage, { sonnetFn: fakeSonnet(payload) });
    expect(r.ran).toBe(true);
    expect(r.driftedFlagged).toBe(0);
    expect(r.reportSlug).toBeUndefined();
  });

  const judged = (holds: boolean): SonnetFn => async (input) => {
    lastPrompt = input.user;
    const ids = [...input.user.matchAll(/^### take (\d+) /gm)].map((m) => Number(m[1]));
    return { text: JSON.stringify(ids.map((take_id) => ({ take_id, holds, reason: "r" }))), modelId: "eu.anthropic.claude-sonnet-4-6", usage: { inputTokens: 1, outputTokens: 1 } };
  };

  it("leaves out a take that is no longer in use or already has a result", async () => {
    const id = await seedDriftedTake("The project will ship in Q1.", "Pushed to Q4.");
    const eng = storage.engine();
    await eng.query("UPDATE synth_takes SET active = false WHERE id = $1", [id]);
    expect((await driftPhase(storage, { sonnetFn: judged(false) })).candidatesConsidered).toBe(0);
    await eng.query("UPDATE synth_takes SET active = true, resolved_at = now(), resolved_quality = 'incorrect', resolved_outcome = false WHERE id = $1", [id]);
    expect((await driftPhase(storage, { sonnetFn: judged(false) })).candidatesConsidered).toBe(0);
  });

  it("asks about a take once for each version of its evidence, so the ones behind it get their turn", async () => {
    const id = await seedDriftedTake("The project will ship in Q1.", "Still on track.");
    const eng = storage.engine();
    await eng.query(`INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, kind, weight, status, model_id, generated_at)
      VALUES ('k2', 'doc1', 'h-old', 'v1', 'The team grows to ten.', 'judgment', 0.4, 'queued', 'm', now() - interval '10 days')`);
    const run = () => driftPhase(storage, { sonnetFn: judged(true), maxCandidates: 1 });
    await run();
    expect(lastPrompt).toContain("ship in Q1");
    await run();
    expect(lastPrompt).toContain("grows to ten");
    lastPrompt = "";
    expect(await run()).toMatchObject({ ran: false, candidatesConsidered: 0 });
    expect(lastPrompt).toBe("");
    await eng.query("UPDATE chunks SET content = 'Pushed to Q4.' WHERE id = 'ck1'");
    await run();
    expect(lastPrompt).toContain("Pushed to Q4");
    expect(lastPrompt).toContain(`take ${id} `);
  });

  it("does not ask again at once about a take the answer left out, nor after an answer nobody can read", async () => {
    await seedDriftedTake("The project will ship in Q1.", "Pushed to Q4.");
    expect((await driftPhase(storage, { sonnetFn: fakeSonnet("no list here") })).candidatesConsidered).toBe(1);
    expect((await driftPhase(storage, { sonnetFn: judged(false) })).candidatesConsidered).toBe(0);
    await storage.engine().query("UPDATE synth_failures SET next_eligible_at = now() - interval '1 minute'");
    expect((await driftPhase(storage, { sonnetFn: judged(false) })).driftedFlagged).toBe(1);
  });

  it("checks a take written on a page against what the page's timeline says since", async () => {
    await putPage(storage, { slug: "projects/shop", title: "Shop", markdown_body: "# Shop\n\n<!--- memrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n| --- | --- | --- | --- | --- | --- | --- |\n| 1 | The shop opens in spring | take | brain | 0.6 | 2026-01-01 | talk |\n<!--- memrain:takes:end -->\n" });
    await syncTakesForPage(storage, "projects/shop");
    const eng = storage.engine();
    await eng.query("UPDATE synth_takes SET generated_at = now() - interval '30 days' WHERE source_ref = 'projects/shop'");
    const event = (text: string, days: number) => eng.query("INSERT INTO timeline_events (slug, occurred_at, event, source_id) VALUES ('projects/shop', now() - $2 * interval '1 day', $1, 'default')", [text, days]);
    await event("The old lease ended", 60);
    expect((await driftPhase(storage, { sonnetFn: judged(false) })).candidatesConsidered).toBe(0);
    await event("The opening moved to autumn", 3);
    const r = await driftPhase(storage, { sonnetFn: judged(false) });
    expect(r).toMatchObject({ candidatesConsidered: 1, driftedFlagged: 1, errors: [] });
    expect(lastPrompt).toContain("The opening moved to autumn");
    expect(lastPrompt).not.toContain("The old lease ended");
  });

  it("pays for nothing when the most opinions a run may check is 0, and never for a plain fact", async () => {
    await seedDriftedTake("The project will ship in Q1.", "Pushed to Q4.");
    const none = { candidatesConsidered: 0, ran: false };
    lastPrompt = "";
    expect(await driftPhase(storage, { sonnetFn: judged(false), maxCandidates: 0 })).toMatchObject(none);
    process.env.MEMRAIN_DRIFT_MAX_CANDIDATES = "0";
    try {
      expect(await driftPhase(storage, { sonnetFn: judged(false) })).toMatchObject(none);
    } finally {
      delete process.env.MEMRAIN_DRIFT_MAX_CANDIDATES;
    }
    await storage.engine().query("UPDATE synth_takes SET kind = 'fact'");
    expect(await driftPhase(storage, { sonnetFn: judged(false) })).toMatchObject(none);
    expect(lastPrompt).toBe("");
  });

  it("does not ask again about a change in text the judge is not shown, but does when the weight it is shown changed", async () => {
    await seedDriftedTake("The project will ship in Q1.", "Still on track. ".repeat(100));
    const eng = storage.engine();
    const asked = async () => (await driftPhase(storage, { sonnetFn: judged(true) })).candidatesConsidered;
    expect(await asked()).toBe(1);
    await eng.query("INSERT INTO chunks (id, document_id, chunk_index, content) VALUES ('ck2', 'doc1', 1, 'Lunch is at noon.')");
    expect(await asked()).toBe(0);
    await eng.query("UPDATE synth_takes SET weight = 0.8");
    expect(await asked()).toBe(1);
  });

  it("reports nothing on an answer without a yes or no, or with both, and asks again later", async () => {
    const id = await seedDriftedTake("The project will ship in Q1.", "Pushed to Q4.");
    for (const reply of [[{ take_id: id }], [{ take_id: id, holds: "maybe" }], [{ take_id: id, holds: false }, { take_id: id, holds: true }]]) {
      await storage.engine().query("DELETE FROM synth_failures");
      expect(await driftPhase(storage, { sonnetFn: fakeSonnet(JSON.stringify(reply)) })).toMatchObject({ candidatesConsidered: 1, driftedFlagged: 0 });
      expect((await storage.engine().query("SELECT kind FROM synth_failures")).rows).toEqual([{ kind: "unparseable" }]);
    }
    await storage.engine().query("DELETE FROM synth_failures");
    expect((await driftPhase(storage, { sonnetFn: fakeSonnet(JSON.stringify([{ take_id: id, holds: "false", reason: "r" }])) })).driftedFlagged).toBe(1);
  });

  it("does not buy the same answers again at once when the report cannot be written", async () => {
    const id = await seedDriftedTake("The project will ship in Q1.", "Pushed to Q4.");
    const eng = storage.engine();
    await eng.query(`INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, kind, weight, status, model_id, generated_at)
      VALUES ('k2', 'doc1', 'h-old', 'v1', 'The team grows to ten.', 'judgment', 0.4, 'queued', 'm', now() - interval '10 days')`);
    const reply: SonnetFn = async (input) => {
      const ids = [...input.user.matchAll(/^### take (\d+) /gm)].map((m) => Number(m[1]));
      return { text: JSON.stringify(ids.map((take_id) => ({ take_id, holds: take_id !== id, reason: "r" }))), modelId: "eu.anthropic.claude-sonnet-4-6", usage: { inputTokens: 1, outputTokens: 1 } };
    };
    await eng.exec("ALTER TABLE pages ADD CONSTRAINT no_report CHECK (type <> 'drift-report')");
    expect(await driftPhase(storage, { sonnetFn: reply })).toMatchObject({ candidatesConsidered: 2, driftedFlagged: 1, errors: [expect.stringContaining("no_report")] });
    await eng.exec("ALTER TABLE pages DROP CONSTRAINT no_report");
    expect((await driftPhase(storage, { sonnetFn: reply })).candidatesConsidered).toBe(0);
    await eng.query("UPDATE synth_failures SET next_eligible_at = now() - interval '1 minute' WHERE kind <> 'skipped'");
    expect(await driftPhase(storage, { sonnetFn: reply })).toMatchObject({ candidatesConsidered: 1, driftedFlagged: 1, errors: [] });
    expect((await driftPhase(storage, { sonnetFn: reply })).candidatesConsidered).toBe(0);
  });

  it("keeps the first report of a day when a second run finds more", async () => {
    await seedDriftedTake("The project will ship in Q1.", "Pushed to Q4.");
    const first = (await driftPhase(storage, { sonnetFn: judged(false) })).reportSlug!;
    await storage.engine().query("UPDATE chunks SET content = 'Pushed to next year.' WHERE id = 'ck1'");
    const second = (await driftPhase(storage, { sonnetFn: judged(false) })).reportSlug!;
    expect(second).not.toBe(first);
    expect(second.startsWith("drift-reports/")).toBe(true);
    expect(await getPage(storage, first)).not.toBeNull();
  });
});
