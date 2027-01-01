/**
 * Reflections phase — hermetic (injected SonnetFn, no Bedrock). Covers
 * transcript → reflection-page write with evidence citation, the
 * sanitizeForPrompt `.text` unwrap regression guard, and the anti-loop
 * exclusion that keeps synthesis-written pages out of the facts-backfill
 * selector (paid synthetic recursion).
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { putPage, getPage } from "../src/core/pages.ts";
import { reflectionsPhase } from "../src/core/synthesis/reflections.ts";
import { conversationFactsBackfillPhase } from "../src/core/cycle/conversation-facts-backfill.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";
import { QUARANTINE_KEY } from "../src/core/quarantine.ts";
import { registerSource } from "../src/core/sources.ts";
import { runCycleOnce } from "../src/core/cycle/index.ts";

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

// A body long enough (>= 200 chars) to clear the transcript floor.
function transcriptBody(i: number): string {
  return (
    `Entry ${i}: spent the afternoon turning the deadline over in my head, ` +
    "weighing whether to ask for more time or push through the weekend. " +
    "Kept circling back to the same knot of anxiety about letting the team down."
  );
}

async function seedTranscripts(n: number): Promise<string[]> {
  const slugs: string[] = [];
  for (let i = 1; i <= n; i++) {
    const slug = `notes/journal-2026-06-0${i}`;
    await putPage(storage, {
      slug,
      type: "note",
      title: `Journal ${i}`,
      markdown_body: transcriptBody(i),
      source_id: "default",
    });
    slugs.push(slug);
  }
  return slugs;
}

/** A quarantined search mirror for page `slug`, as the content gate leaves one. */
async function quarantineMirror(slug: string): Promise<void> {
  await storage.engine().query(
    `INSERT INTO documents (id, source_path, title, frontmatter) VALUES ($1, $2, 't', $3::text::jsonb)`,
    [`held-${slug}`, `page://${slug}`, JSON.stringify({ [QUARANTINE_KEY]: { patterns: ["test"] } })],
  );
}

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-reflections-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});

afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
  delete process.env.MEMRAIN_REFLECTIONS;
  delete process.env.MEMRAIN_REFLECTIONS_BUDGET_USD;
  delete process.env.MEMRAIN_REFLECTIONS_SOURCE;
});

describe("reflectionsPhase", () => {
  // Value: protects=the pass reads the source the operator's conversations live
  // in; fails_when=the scope is pinned to "default" again; why_new=every other
  // case seeds "default"; seam=none
  it("reads and writes the source MEMRAIN_REFLECTIONS_SOURCE names", async () => {
    await registerSource(storage.engine(), { id: "tom", kind: "other", pathPrefix: "/tom" });
    for (let i = 1; i <= 3; i++) {
      await putPage(storage, {
        slug: `transcripts/talk-${i}`, type: "note", title: `Talk ${i}`,
        markdown_body: transcriptBody(i), source_id: "tom",
      });
    }
    process.env.MEMRAIN_REFLECTIONS_SOURCE = "tom";
    lastPrompt = "";
    const payload = JSON.stringify([{
      topic_slug: "deadline-weighing",
      title: "Weighing the deadline",
      body: "Kept weighing the deadline, see [[transcripts/talk-1]].",
      evidence: ["transcripts/talk-1", "transcripts/talk-2"],
    }]);
    const r = await reflectionsPhase(storage, { sonnetFn: fakeSonnet(payload) });
    expect(lastPrompt).toContain("Entry 1:");
    expect(r.reflectionsWritten).toBe(1);
    const owner = await storage.engine().query<{ source_id: string }>(
      "SELECT source_id FROM pages WHERE slug = 'reflections/deadline-weighing' AND deleted_at IS NULL",
    );
    expect(owner.rows.map((x) => x.source_id)).toEqual(["tom"]);
  });

  // Value: protects=every source of the brain gets the nightly pass and a member's own source never does; fails_when=the cycle runs the phase on one source, or on a member's; why_new=no test drove the phase through the cycle; seam=the Bedrock client
  it("the cycle runs it on every source of the brain, and on no member's", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO members (id) VALUES ('kim')`);
    for (const id of ["chat", "kim-notes"]) await registerSource(e, { id, kind: "other", pathPrefix: `/${id}` });
    await e.query(`INSERT INTO member_sources (source_id, member_id, kind) VALUES ('kim-notes', 'kim', 'mailbox')`);
    for (const source of ["default", "chat", "kim-notes"]) {
      for (let i = 1; i <= 3; i++) {
        await putPage(storage, {
          slug: `talks/${source}-${i}`, type: "note", title: `Talk ${i}`,
          markdown_body: `${transcriptBody(i)} Said in ${source}.`, source_id: source,
        });
      }
    }
    process.env.MEMRAIN_REFLECTIONS = "1";
    const prompts: string[] = [];
    const send = spyOn(BedrockRuntimeClient.prototype, "send").mockImplementation((async (cmd: unknown) => {
      const prompt = JSON.stringify((cmd as { input: unknown }).input);
      prompts.push(prompt);
      const source = prompt.includes("talks/chat-1") ? "chat" : "default";
      return {
        output: { message: { role: "assistant", content: [{ text: JSON.stringify([{
          topic_slug: "deadline", title: "Deadline", body: `Weighed the deadline, see [[talks/${source}-1]].`,
          evidence: [`talks/${source}-1`, `talks/${source}-2`],
        }]) }] } },
        usage: { inputTokens: 200, outputTokens: 80 },
        stopReason: "end_turn",
      };
    }) as never);
    try {
      const r = await runCycleOnce(e, { storage, phases: ["reflections"] });
      expect(r.phases[0]).toMatchObject({ status: "ok", detail: { ran: true, reflectionsWritten: 2, errors: [] } });
    } finally {
      send.mockRestore();
    }
    // The first sort judges each of the six talks; each source then has one Takeaways call.
    expect(prompts.filter((p) => p.includes("You distil"))).toHaveLength(2);
    expect(prompts.join("")).not.toContain("kim-notes");
    // A page name belongs to one source, so the second source's page carries its id.
    const pages = await e.query<{ slug: string; source_id: string }>(
      `SELECT slug, source_id FROM pages WHERE slug LIKE 'reflections/%' ORDER BY slug`,
    );
    expect(pages.rows).toEqual([
      { slug: "reflections/deadline", source_id: "default" },
      { slug: "reflections/deadline-chat", source_id: "chat" },
    ]);
  });

  it("leaves a transcript the content gate quarantined out of the prompt", async () => {
    const slugs = await seedTranscripts(3);
    await quarantineMirror(slugs[0]!);
    await reflectionsPhase(storage, { sonnetFn: fakeSonnet("[]") });
    expect(lastPrompt).toContain("Entry 2:");
    expect(lastPrompt).not.toContain("Entry 1:");
  });

  // Value: protects=a page that opts out of model reads (model-read-opt-out.ts) never reaches this phase's model; fails_when=the phase's selection stops applying the shared predicate; why_new=only quarantine was covered; seam=none
  it("leaves a page that opts out of model reads out of the prompt", async () => {
    const slugs = await seedTranscripts(3);
    await putPage(storage, {
      slug: slugs[0]!, type: "note", title: "Journal 1", markdown_body: transcriptBody(1), source_id: "default",
      compiled_truth: { ingest_tier: "private", facts_extraction: false },
    });
    await reflectionsPhase(storage, { sonnetFn: fakeSonnet("[]") });
    expect(lastPrompt).toContain("Entry 2:");
    expect(lastPrompt).not.toContain("Entry 1:");
  });

  it("writes a reflection page from structured output, citing transcripts", async () => {
    const slugs = await seedTranscripts(3);
    const payload = JSON.stringify([
      {
        topic_slug: "deadline-anxiety",
        title: "Recurring deadline anxiety",
        body: `The deadline keeps pulling my focus, see [[${slugs[0]}]]. "I will launch a secret moon project".`,
        evidence: slugs,
      },
    ]);
    const r = await reflectionsPhase(storage, { sonnetFn: fakeSonnet(payload) });
    expect(r.ran).toBe(true);
    expect(r.reflectionsWritten).toBe(1);

    // The prompt must carry the actual transcript prose — regression guard for
    // the sanitizeForPrompt `.text` unwrap (a bare object renders "[object Object]").
    expect(lastPrompt).toContain("deadline");
    expect(lastPrompt).not.toContain("[object Object]");

    expect((await storage.engine().query<{ written_by_principal: string }>(
      "SELECT written_by_principal FROM page_versions WHERE slug=$1 ORDER BY version_n DESC LIMIT 1", ["reflections/deadline-anxiety"])).rows[0]?.written_by_principal).toBe("operator");
    const page = await getPage(storage, "reflections/deadline-anxiety");
    expect(page).not.toBeNull();
    expect(page!.title).toBe("Recurring deadline anxiety");
    expect(page!.markdown_body).toStartWith("---\nunverified_quotes:");
    expect(page!.markdown_body).toContain("I will launch a secret moon project [unverified]");
    expect(page!.markdown_body).toContain(`[[${slugs[0]}]]`);
    await putPage(storage, { slug: "reflections/deadline-anxiety", markdown_body: "human edit", written_by: "operator" });
    // A new transcript on the same topic: the cited ones are not sent again.
    const fresh = "notes/journal-2026-06-09";
    await putPage(storage, { slug: fresh, type: "note", title: "Journal 9", markdown_body: transcriptBody(9), source_id: "default" });
    const held = await reflectionsPhase(storage, {
      sonnetFn: fakeSonnet(JSON.stringify([{ topic_slug: "deadline-anxiety", title: "Deadline anxiety", body: `Again, see [[${fresh}]].`, evidence: [fresh] }])),
    });
    expect(held.pagesHeld).toBe(1);
    expect(held.reflectionsWritten).toBe(0);
    expect((await getPage(storage, "reflections/deadline-anxiety"))?.markdown_body).toBe("human edit");
  });

  it("does not reflect again on transcripts a written reflection cites", async () => {
    const slugs = await seedTranscripts(3);
    const payload = JSON.stringify([
      { topic_slug: "deadline-anxiety", title: "Deadline anxiety", body: `It keeps coming back, see [[${slugs[0]}]].`, evidence: slugs },
    ]);
    expect((await reflectionsPhase(storage, { sonnetFn: fakeSonnet(payload) })).reflectionsWritten).toBe(1);
    const linked = await storage.engine().query<{ target_slug: string }>(
      "SELECT target_slug FROM links WHERE source_slug = 'reflections/deadline-anxiety' ORDER BY target_slug",
    );
    expect(linked.rows.map((r) => r.target_slug)).toEqual([...slugs].sort());
    let calls = 0;
    const again = await reflectionsPhase(storage, {
      sonnetFn: async (input) => {
        calls++;
        return fakeSonnet(payload)(input);
      },
    });
    expect(calls).toBe(0);
    expect(again.reflectionsWritten).toBe(0);
  });

  it("drops a reflection that cites no valid transcript slug", async () => {
    await seedTranscripts(3);
    const payload = JSON.stringify([
      {
        topic_slug: "phantom",
        title: "Phantom reflection",
        body: "cites nothing real",
        evidence: ["notes/does-not-exist"],
      },
    ]);
    const r = await reflectionsPhase(storage, { sonnetFn: fakeSonnet(payload) });
    expect(r.ran).toBe(true);
    expect(r.reflectionsWritten).toBe(0);
    expect(await getPage(storage, "reflections/phantom")).toBeNull();
  });

  it("spends nothing when MEMRAIN_REFLECTIONS_BUDGET_USD=0 (no Sonnet call)", async () => {
    process.env.MEMRAIN_REFLECTIONS_BUDGET_USD = "0";
    await seedTranscripts(3);
    let calls = 0;
    const counting: SonnetFn = async (input) => {
      calls += 1;
      return fakeSonnet("[]")(input);
    };
    const r = await reflectionsPhase(storage, { sonnetFn: counting });
    expect(calls).toBe(0);
    expect(r.ran).toBe(false);
    expect(r.budgetExhausted).toBe(true);
    expect(r.reflectionsWritten).toBe(0);
    expect(r.reason).toContain("budget");
  });

  /**
   * The JSON-array salvage must stay linear in reply length. Unbounded,
   * `/\[[\s\S]*\]/` re-scanned to the end of the reply from every `[`: a 16 K
   * run of `[` measured 97 ms through this phase, ratio 3.76-4.25 on a
   * doubling (quadratic). The span is now bounded by REFLECTIONS_MAX_TOKENS,
   * and this holds that bound in place. The ceiling is loose on purpose —
   * linear finishes in about a second, quadratic needs half a minute.
   */
  it("stays linear when the model answers with a 250 K run of brackets", async () => {
    await seedTranscripts(3);
    const started = performance.now();
    const r = await reflectionsPhase(storage, { sonnetFn: fakeSonnet("[".repeat(250_000)) });
    const elapsed = performance.now() - started;
    expect(r.ran).toBe(true);
    // Nothing parses out of that reply — the proof the scan did the work.
    expect(r.reflectionsWritten).toBe(0);
    // The reply is read twice; a slow runner needs 8.5 s, a quadratic scan minutes.
    expect(elapsed).toBeLessThan(20_000);
  }, 30_000);
});

describe("anti-loop: synthesis pages excluded from facts-backfill", () => {
  it("does not consider reflections/ or patterns/ pages", async () => {
    // One real transcript (eligible) plus two synthesis-written pages that must
    // be skipped, so we never pay to re-derive our own output.
    await putPage(storage, {
      slug: "notes/real-transcript",
      type: "note",
      markdown_body: transcriptBody(1),
    });
    await putPage(storage, {
      slug: "reflections/deadline-anxiety",
      type: "note",
      markdown_body: transcriptBody(2),
      written_by: "reflection",
    });
    await putPage(storage, {
      slug: "patterns/deadline-anxiety",
      type: "note",
      markdown_body: transcriptBody(3),
      written_by: "patterns",
    });

    const noFacts: SonnetFn = async () => ({
      text: JSON.stringify({ facts: [] }),
      modelId: "eu.anthropic.claude-sonnet-4-6",
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    const r = await conversationFactsBackfillPhase(storage, { sonnetFn: noFacts });
    expect(r.ran).toBe(true);
    // Only the real transcript is eligible; the two synthesis pages are excluded.
    expect(r.pagesConsidered).toBe(1);
  });
});
