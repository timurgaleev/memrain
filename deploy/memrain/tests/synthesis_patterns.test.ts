/**
 * Patterns phase — hermetic (injected SonnetFn, no Bedrock). Covers the
 * insufficient-evidence skip, structured-JSON → pattern-page write, and
 * evidence-slug validation.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { putPage, getPage } from "../src/core/pages.ts";
import { patternsPhase, patternsStateKey } from "../src/core/synthesis/patterns.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";

let tmp: string;
let storage: Storage;

let lastPrompt = "";
const fakeSonnet = (text: string): SonnetFn => async (input) => {
  lastPrompt = input.user;
  return {
    text,
    modelId: "eu.anthropic.claude-sonnet-4-6",
    usage: { inputTokens: 200, outputTokens: 80 },
  };
};

async function seedReflections(n: number): Promise<string[]> {
  const slugs: string[] = [];
  for (let i = 1; i <= n; i++) {
    const slug = `reflections/2026-06-0${i}`;
    await putPage(storage, {
      slug,
      type: "note",
      title: `Reflection ${i}`,
      markdown_body: `Felt anxious about the deadline again today. Entry ${i}.`,
      source_id: "default",
    });
    slugs.push(slug);
  }
  return slugs;
}

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-patterns-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});

afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
  delete process.env.MEMRAIN_PATTERNS;
  delete process.env.MEMRAIN_PATTERNS_BUDGET_USD;
});

async function forgetLastRun(): Promise<void> {
  await storage.engine().query(`DELETE FROM config WHERE key = $1`, [patternsStateKey("default")]);
}

async function writeLastRun(run: Record<string, unknown>): Promise<void> {
  await storage.engine().query(
    `INSERT INTO config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [patternsStateKey("default"), JSON.stringify(run)],
  );
}

async function readLastRun(): Promise<Record<string, unknown> | null> {
  const r = await storage.engine().query<{ value: string }>(`SELECT value FROM config WHERE key = $1`, [patternsStateKey("default")]);
  return r.rows[0] ? JSON.parse(r.rows[0].value) : null;
}

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

function countingSonnet(): { fn: SonnetFn; calls: () => number } {
  let calls = 0;
  return {
    fn: async (input) => {
      calls += 1;
      return fakeSonnet("[]")(input);
    },
    calls: () => calls,
  };
}

describe("patternsPhase run gates", () => {
  it("makes no model call when no reflection changed since the last run", async () => {
    await seedReflections(3);
    const c = countingSonnet();
    expect((await patternsPhase(storage, { sonnetFn: c.fn })).ran).toBe(true);
    // Even past the minimum interval, unchanged evidence is not paid for again.
    await writeLastRun({ ...(await readLastRun()), at: hoursAgo(7) });
    const again = await patternsPhase(storage, { sonnetFn: c.fn });
    expect(c.calls()).toBe(1);
    expect(again.ran).toBe(false);
    expect(again.reason).toContain("no new evidence");
  });

  it("waits the minimum interval after a run, then runs on new evidence", async () => {
    await seedReflections(3);
    const c = countingSonnet();
    await patternsPhase(storage, { sonnetFn: c.fn });
    await putPage(storage, { slug: "reflections/2026-06-09", type: "note", title: "Reflection 9", markdown_body: "Anxious about the deadline once more.", source_id: "default" });
    const early = await patternsPhase(storage, { sonnetFn: c.fn });
    expect(c.calls()).toBe(1);
    expect(early.ran).toBe(false);
    expect(early.reason).toContain("min interval");
    await writeLastRun({ ...(await readLastRun()), at: hoursAgo(7) });
    expect((await patternsPhase(storage, { sonnetFn: c.fn })).ran).toBe(true);
    expect(c.calls()).toBe(2);
  });

  it("keeps the evidence mark when a pattern page fails to write, so the next run retries", async () => {
    const slugs = await seedReflections(3);
    const payload = JSON.stringify([{ topic_slug: "deadline-anxiety", title: "Deadline anxiety", body: "Deadline stress recurs.", evidence: slugs }]);
    const e = storage.engine();
    await e.query(`CREATE FUNCTION patterns_boom() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.slug = 'patterns/deadline-anxiety' THEN RAISE EXCEPTION 'boom'; END IF; RETURN NEW; END $$`);
    await e.query(`CREATE TRIGGER patterns_boom BEFORE INSERT ON pages FOR EACH ROW EXECUTE FUNCTION patterns_boom()`);
    const failed = await patternsPhase(storage, { sonnetFn: fakeSonnet(payload) });
    expect(failed.errors).toHaveLength(1);
    expect(Date.parse((await readLastRun())!.evidence_at as string)).toBe(0);
    await e.query(`DROP TRIGGER patterns_boom ON pages`);
    await writeLastRun({ ...(await readLastRun()), at: hoursAgo(7) });
    const retried = await patternsPhase(storage, { sonnetFn: fakeSonnet(payload) });
    expect(retried.patternsWritten).toBe(1);
  });

  it("records the run's cost, reflections and evidence watermark", async () => {
    await seedReflections(3);
    const r = await patternsPhase(storage, { sonnetFn: countingSonnet().fn });
    const run = await readLastRun();
    expect(run).toMatchObject({ reflections: 3, budget_skips: 0 });
    expect(run!.cost_usd).toBeCloseTo(r.spentUsd, 10);
    expect(Number.isFinite(Date.parse(run!.evidence_at as string))).toBe(true);
  });

  it("skips before any spend when the budget cannot fit min_evidence at the recorded cost", async () => {
    await seedReflections(3);
    process.env.MEMRAIN_PATTERNS_BUDGET_USD = "1";
    // $0.30 per reflection, x1.25 margin: a $1 cap fits 2, below min_evidence 3.
    await writeLastRun({ at: hoursAgo(7), evidence_at: hoursAgo(48), cost_usd: 0.9, reflections: 3, budget_skips: 0 });
    const c = countingSonnet();
    const r = await patternsPhase(storage, { sonnetFn: c.fn });
    expect(c.calls()).toBe(0);
    expect(r.ran).toBe(false);
    expect(r.spentUsd).toBe(0);
    expect(r.reason).toContain("insufficient_cycle_budget");
    expect((await readLastRun())!.budget_skips).toBe(1);
  });

  it("submits only the newest reflections the budget fits", async () => {
    await seedReflections(5);
    process.env.MEMRAIN_PATTERNS_BUDGET_USD = "0.5";
    // $0.10 per reflection, x1.25 margin: a $0.50 cap fits 4 of 5.
    await writeLastRun({ at: hoursAgo(7), evidence_at: hoursAgo(48), cost_usd: 0.3, reflections: 3, budget_skips: 0 });
    const r = await patternsPhase(storage, { sonnetFn: countingSonnet().fn });
    expect(r.ran).toBe(true);
    expect(lastPrompt).toContain("Reflections in scope: 4.");
  });

  it("probes at min_evidence after three budget skips", async () => {
    await seedReflections(5);
    process.env.MEMRAIN_PATTERNS_BUDGET_USD = "1";
    await writeLastRun({ at: hoursAgo(7), evidence_at: hoursAgo(48), cost_usd: 0.9, reflections: 3, budget_skips: 3 });
    const r = await patternsPhase(storage, { sonnetFn: countingSonnet().fn });
    expect(r.ran).toBe(true);
    expect(lastPrompt).toContain("Reflections in scope: 3.");
  });
});

describe("patternsPhase", () => {
  // Value: protects=a theme is something that came up in several conversations; fails_when=takeaways are counted, so one long conversation makes a "recurring" theme; why_new=every fixture had one takeaway per conversation.
  it("counts conversations, not takeaways", async () => {
    const takeaway = (name: string, ...from: string[]) => putPage(storage, {
      slug: `reflections/${name}`, type: "note", title: name, source_id: "default",
      markdown_body: `Anxious about the deadline, see [[people/anna]] and [[${from[0]}]]. ${name}\n\n## Sources\n${from.map((f) => `- [[${f}]]`).join("\n")}\n`,
    });
    const theme = (...evidence: string[]) => fakeSonnet(JSON.stringify([{ topic_slug: "deadline", title: "Deadline", body: "It recurs.", evidence: evidence.map((e) => `reflections/${e}`) }]));
    for (const n of ["a", "b", "c"]) await takeaway(n, "talks/monday");
    let calls = 0;
    const r = await patternsPhase(storage, { sonnetFn: async (i) => { calls += 1; return theme("a", "b", "c")(i); } });
    expect(calls).toBe(0);
    expect(r.reason).toContain("1 conversation");

    // Enough conversations in all, but the theme itself rests on one: still no theme.
    await takeaway("d", "talks/tuesday");
    await takeaway("e", "talks/friday");
    expect((await patternsPhase(storage, { sonnetFn: theme("a", "b", "c") })).patternsWritten).toBe(0);
    expect(lastPrompt).toContain("conversation 1");
    await forgetLastRun();
    expect((await patternsPhase(storage, { sonnetFn: theme("a", "d", "e") })).patternsWritten).toBe(1);

    // A run the budget trims keeps one takeaway of each conversation rather than the newest three of one.
    for (const n of ["x", "y", "z"]) await takeaway(n, "talks/monday");
    await writeLastRun({ at: hoursAgo(7), evidence_at: hoursAgo(48), cost_usd: 0.75, reflections: 3, budget_skips: 0 });
    const trimmed = await patternsPhase(storage, { sonnetFn: theme("z", "d", "e") });
    expect(trimmed.patternsWritten).toBe(1);
  });

  it("skips when reflections are below min_evidence", async () => {
    await seedReflections(2); // default minEvidence = 3
    const r = await patternsPhase(storage, { sonnetFn: fakeSonnet("[]") });
    expect(r.ran).toBe(false);
    expect(r.reflectionsConsidered).toBe(2);
  });

  it("writes a pattern page from structured output, citing evidence", async () => {
    const slugs = await seedReflections(3);
    const payload = JSON.stringify([
      {
        topic_slug: "deadline-anxiety",
        title: "Recurring deadline anxiety",
        body: 'You return to deadline stress across several entries. "I will launch a secret moon project".',
        evidence: slugs,
      },
    ]);
    const r = await patternsPhase(storage, { sonnetFn: fakeSonnet(payload) });
    expect(r.ran).toBe(true);
    expect(r.patternsWritten).toBe(1);

    // The prompt must carry the actual reflection content — regression guard for
    // the sanitizeForPrompt `.text` unwrap (a bare object renders "[object Object]").
    expect(lastPrompt).toContain("deadline");
    expect(lastPrompt).not.toContain("[object Object]");

    expect((await storage.engine().query<{ written_by_principal: string }>(
      "SELECT written_by_principal FROM page_versions WHERE slug=$1 ORDER BY version_n DESC LIMIT 1", ["patterns/deadline-anxiety"])).rows[0]?.written_by_principal).toBe("operator");
    const page = await getPage(storage, "patterns/deadline-anxiety");
    expect(page).not.toBeNull();
    expect(page!.title).toBe("Recurring deadline anxiety");
    expect(page!.markdown_body).toStartWith("---\nunverified_quotes:");
    expect(page!.markdown_body).toContain("I will launch a secret moon project [unverified]");
    // Evidence wikilinks are appended.
    expect(page!.markdown_body).toContain(`[[${slugs[0]}]]`);
    await putPage(storage, { slug: "patterns/deadline-anxiety", markdown_body: "human edit", written_by: "operator" });
    await forgetLastRun();
    const held = await patternsPhase(storage, { sonnetFn: fakeSonnet(payload) });
    expect(held.pagesHeld).toBe(1);
    expect(held.patternsWritten).toBe(0);
    expect((await getPage(storage, "patterns/deadline-anxiety"))?.markdown_body).toBe("human edit");
  });

  // Value: protects=a page that opts out of model reads (model-read-opt-out.ts) never reaches this phase's model; fails_when=the phase's selection stops applying the shared predicate; why_new=only quarantine was covered; seam=none
  it("leaves a reflection that opts out of model reads out of the prompt", async () => {
    const slugs = await seedReflections(4);
    await putPage(storage, {
      slug: slugs[0]!, type: "note", title: "Reflection 1", markdown_body: "Felt anxious about the deadline again today. Entry 1.",
      source_id: "default", compiled_truth: { facts_extraction: false },
    });
    await patternsPhase(storage, { sonnetFn: fakeSonnet("[]") });
    expect(lastPrompt).toContain("Entry 2.");
    expect(lastPrompt).not.toContain("Entry 1.");
  });

  it("shows existing pattern pages to the model so a known theme keeps its slug", async () => {
    await seedReflections(3);
    await putPage(storage, {
      slug: "patterns/deadline-anxiety",
      type: "note",
      title: "Recurring deadline anxiety",
      markdown_body: "Older pattern page.",
      source_id: "default",
      written_by: "patterns",
    });
    await patternsPhase(storage, { sonnetFn: fakeSonnet("[]") });
    expect(lastPrompt).toContain("EXISTING PATTERN PAGES");
    expect(lastPrompt).toContain("deadline-anxiety — Recurring deadline anxiety");
  });

  it("drops a pattern that cites too few DISTINCT valid reflections", async () => {
    const slugs = await seedReflections(3);
    const payload = JSON.stringify([
      {
        topic_slug: "thin",
        title: "Thin pattern",
        body: "only one citation",
        evidence: [slugs[0], slugs[0], "reflections/does-not-exist"],
      },
    ]);
    const r = await patternsPhase(storage, { sonnetFn: fakeSonnet(payload) });
    expect(r.ran).toBe(true);
    expect(r.patternsWritten).toBe(0);
    expect(await getPage(storage, "patterns/thin")).toBeNull();
  });

  it("spends nothing when MEMRAIN_PATTERNS_BUDGET_USD=0 (no Sonnet call)", async () => {
    process.env.MEMRAIN_PATTERNS_BUDGET_USD = "0";
    await seedReflections(3);
    let calls = 0;
    const counting: SonnetFn = async (input) => {
      calls += 1;
      return fakeSonnet("[]")(input);
    };
    const r = await patternsPhase(storage, { sonnetFn: counting });
    expect(calls).toBe(0);
    expect(r.ran).toBe(false);
    expect(r.budgetExhausted).toBe(true);
    expect(r.spentUsd).toBe(0);
    expect(r.reason).toContain("budget");
  });
});
