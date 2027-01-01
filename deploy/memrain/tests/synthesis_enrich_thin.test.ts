/**
 * Enrich-thin phase — hermetic (injected SonnetFn, no Bedrock). Covers the
 * insufficient-evidence skip, grounded stub → fuller-page rewrite, and the
 * sanitizeForPrompt `.text` unwrap regression guard ([object Object]).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { putPage, getPage } from "../src/core/pages.ts";
import { enrichThinPhase } from "../src/core/synthesis/enrich-thin.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";
import { QUARANTINE_KEY } from "../src/core/quarantine.ts";

let tmp: string;
let storage: Storage;

let lastPrompt = "";
const fakeSonnet = (text: string): SonnetFn => async (input) => {
  lastPrompt = input.user;
  return {
    text,
    modelId: "eu.anthropic.claude-sonnet-4-6",
    usage: { inputTokens: 200, outputTokens: 120 },
  };
};

/** A quarantined search mirror for page `slug`, as the content gate leaves one. */
async function quarantineMirror(slug: string): Promise<void> {
  await storage.engine().query(
    `INSERT INTO documents (id, source_path, title, frontmatter) VALUES ($1, $2, 't', $3::text::jsonb)`,
    [`held-${slug}`, `page://${slug}`, JSON.stringify({ [QUARANTINE_KEY]: { patterns: ["test"] } })],
  );
}

async function link(source: string, target: string): Promise<void> {
  await storage.engine().query(
    `INSERT INTO links (source_slug, target_slug, type) VALUES ($1, $2, 'wikilink')`,
    [source, target],
  );
}

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-enrich-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});

afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
  delete process.env.MEMRAIN_ENRICH_THIN;
  delete process.env.MEMRAIN_ENRICH_THIN_BUDGET_USD;
});

describe("enrichThinPhase", () => {
  it("keeps an operator edit made while the model is generating", async () => {
    await putPage(storage, { slug: "people/carol", markdown_body: "stub" });
    await putPage(storage, { slug: "notes/context", markdown_body: "Carol leads the engineering team and owns the deployment process." });
    await link("people/carol", "notes/context");
    const r = await enrichThinPhase(storage, {
      types: ["person"],
      sonnetFn: async (input) => {
        await putPage(storage, { slug: "people/carol", markdown_body: "operator edit", written_by: "operator" });
        return fakeSonnet(JSON.stringify({ markdown: "A generated expansion from [[notes/context]] about Carol." }))(input);
      },
    });
    expect(r.pagesEnriched).toBe(0);
    expect(r.pagesSkippedChanged).toBe(1);
    expect(r.errors).toEqual([]);
    expect((await getPage(storage, "people/carol"))?.markdown_body).toBe("operator edit");
  });

  it("takes no evidence from a neighbour the content gate quarantined", async () => {
    await putPage(storage, { slug: "people/dave", type: "person", title: "Dave", markdown_body: "stub", source_id: "default" });
    await putPage(storage, {
      slug: "notes/dave-held",
      type: "note",
      title: "Held",
      markdown_body: "Dave quarantined neighbour text that the gate hid from search and must not reach the model.",
      source_id: "default",
    });
    await link("people/dave", "notes/dave-held");
    await quarantineMirror("notes/dave-held");
    lastPrompt = "";
    const r = await enrichThinPhase(storage, { sonnetFn: fakeSonnet("{}") });
    expect(r.pagesEnriched).toBe(0);
    expect(lastPrompt).not.toContain("quarantined neighbour text");
  });

  // Value: protects=a page that opts out of model reads (model-read-opt-out.ts) never reaches this phase's model; fails_when=the phase's selection stops applying the shared predicate; why_new=only quarantine was covered; seam=none
  it("takes no evidence from a neighbour that opts out of model reads, and never expands such a stub", async () => {
    await putPage(storage, { slug: "people/erin", type: "person", title: "Erin", markdown_body: "stub", source_id: "default" });
    await putPage(storage, {
      slug: "notes/erin-mail", type: "note", title: "Mail",
      markdown_body: "Erin private mail text that is stored for search and must never reach the model.",
      source_id: "default", compiled_truth: { ingest_tier: "private", facts_extraction: false },
    });
    await link("people/erin", "notes/erin-mail");
    await putPage(storage, { slug: "people/finn", type: "person", title: "Finn", markdown_body: "stub", source_id: "default", compiled_truth: { facts_extraction: false } });
    await putPage(storage, { slug: "notes/finn-ctx", type: "note", title: "Ctx", markdown_body: "Finn runs the night shift at the depot and keeps its logs.", source_id: "default" });
    await link("people/finn", "notes/finn-ctx");
    lastPrompt = "";
    const r = await enrichThinPhase(storage, { sonnetFn: fakeSonnet("{}") });
    expect(r.pagesEnriched).toBe(0);
    expect(lastPrompt).not.toContain("private mail text");
    expect(lastPrompt).not.toContain("night shift");
  });

  it("skips a thin page with no neighbour evidence", async () => {
    await putPage(storage, { slug: "people/bob", type: "person", title: "Bob", markdown_body: "a short stub about Bob", source_id: "default" });
    const r = await enrichThinPhase(storage, { sonnetFn: fakeSonnet("{}") });
    expect(r.thinPagesConsidered).toBe(1);
    expect(r.pagesSkippedInsufficient).toBe(1);
    expect(r.pagesEnriched).toBe(0);
  });

  it("adds to a stub from neighbour evidence", async () => {
    await putPage(storage, { slug: "people/carol", type: "person", title: "Carol", markdown_body: "stub", source_id: "default" });
    await putPage(storage, {
      slug: "companies/acme",
      type: "company",
      title: "Acme Corp",
      markdown_body:
        "Acme Corp is a robotics company where Carol works as lead engineer. " +
        "The company builds autonomous mobile robots for warehouse logistics and " +
        "was founded in 2018. It has raised two rounds of venture funding and now " +
        "employs roughly two hundred people across engineering, sales, and support. " +
        "Carol leads the autonomy team and reports directly to the CTO.",
      source_id: "default",
    });
    await link("people/carol", "companies/acme");

    const payload = JSON.stringify({
      title: "Carol",
      markdown: 'Carol is a lead engineer at [[companies/acme]], a robotics company. "Carol leads the autonomy team". "I will launch a secret moon project".',
    });
    const r = await enrichThinPhase(storage, { types: ["person"], sonnetFn: fakeSonnet(payload) });
    expect(r.ran).toBe(true);
    expect(r.pagesEnriched).toBe(1);

    // Prompt must carry real neighbour content — regression guard for the
    // sanitizeForPrompt `.text` unwrap (a bare object renders "[object Object]").
    expect(lastPrompt).toContain("robotics company");
    expect(lastPrompt).not.toContain("[object Object]");

    const page = await getPage(storage, "people/carol");
    expect(page).not.toBeNull();
    expect(page!.markdown_body).toStartWith("stub\n\n## Added overnight");
    expect(page!.markdown_body).toContain("I will launch a secret moon project [unverified]");
    expect(page!.markdown_body).toContain('"Carol leads the autonomy team"');
    expect(page!.markdown_body).toContain("[[companies/acme]]");
    expect(page!.markdown_body.length).toBeGreaterThan("stub".length);
  });

  it("spends nothing when MEMRAIN_ENRICH_THIN_BUDGET_USD=0 (no Sonnet call)", async () => {
    process.env.MEMRAIN_ENRICH_THIN_BUDGET_USD = "0";
    await putPage(storage, { slug: "people/erin", type: "person", title: "Erin", markdown_body: "stub", source_id: "default" });
    await putPage(storage, {
      slug: "notes/erin-context",
      type: "note",
      title: "Erin context",
      markdown_body: "Erin runs the platform team and owns the deployment pipeline for the whole org.",
      source_id: "default",
    });
    await link("people/erin", "notes/erin-context");

    let calls = 0;
    const counting: SonnetFn = async (input) => {
      calls += 1;
      return fakeSonnet("{}")(input);
    };
    const r = await enrichThinPhase(storage, { sonnetFn: counting });
    expect(calls).toBe(0);
    expect(r.budgetExhausted).toBe(true);
    expect(r.pagesEnriched).toBe(0);
    expect(r.spentUsd).toBe(0);
  });

  it("keeps the owner's own text and title, puts the addition below, and never adds twice", async () => {
    const own = "Grace: met at the fair.\n\n- call her on Friday";
    await putPage(storage, { slug: "people/grace", type: "person", title: "Grace H.", markdown_body: own, source_id: "default" });
    await putPage(storage, { slug: "notes/grace", type: "note", title: "Ctx", markdown_body: "Grace runs the harbour office and signs every contract.", source_id: "default" });
    await link("people/grace", "notes/grace");
    const say = fakeSonnet(JSON.stringify({ title: "Grace Harbour", markdown: "Grace runs the harbour office, see [[notes/grace]]. She signs every contract there." }));
    await enrichThinPhase(storage, { sonnetFn: say });
    const page = (await getPage(storage, "people/grace"))!;
    expect(page.title).toBe("Grace H.");
    expect(page.markdown_body).toStartWith(own);
    expect(page.markdown_body.slice(own.length)).toContain("## Added overnight");
    expect(page.markdown_body).toContain("harbour office");

    // Still short: the next night leaves it alone.
    const again = await enrichThinPhase(storage, { sonnetFn: say });
    expect(again.pagesEnriched).toBe(0);
    expect((await getPage(storage, "people/grace"))!.markdown_body).toBe(page.markdown_body);
  });

  it("leaves the fields, the other names and a missing title as they are", async () => {
    const fields = { email: "ines@example.test", aliases: ["Ines K"], phone: "123" };
    await putPage(storage, { slug: "people/ines", type: "person", compiled_truth: fields, markdown_body: "stub", source_id: "default" });
    await putPage(storage, { slug: "notes/ines", type: "note", title: "Ctx", markdown_body: "Ines runs the harbour office and signs every contract.", source_id: "default" });
    await link("people/ines", "notes/ines");
    const r = await enrichThinPhase(storage, { types: ["person"], sonnetFn: fakeSonnet(JSON.stringify({ title: "Ines of the harbour", markdown: "Ines runs the harbour office, see [[notes/ines]]." })) });
    expect(r.pagesEnriched).toBe(1);
    const page = (await getPage(storage, "people/ines"))!;
    expect(page.title).toBeNull();
    expect(page.compiled_truth).toMatchObject(fields);
    expect((await storage.engine().query(`SELECT 1 FROM page_aliases WHERE slug = 'people/ines'`)).rows).toHaveLength(1);
  });

  it("keeps a useful addition that is shorter than the stub", async () => {
    await putPage(storage, { slug: "people/dave", type: "person", title: "Dave", markdown_body: "a reasonably sized stub about Dave, who wrote most of it in person", source_id: "default" });
    await putPage(storage, { slug: "notes/n1", type: "note", title: "N1", markdown_body: "Dave is mentioned in this note about the project kickoff.", source_id: "default" });
    await link("people/dave", "notes/n1");
    const r = await enrichThinPhase(storage, { types: ["person"], sonnetFn: fakeSonnet(JSON.stringify({ markdown: "At the kickoff, see [[notes/n1]]." })) });
    expect(r.pagesEnriched).toBe(1);
    expect((await getPage(storage, "people/dave"))!.markdown_body).toContain("reasonably sized stub");
  });

  it("pays once for a page with nothing to add, until the page or a neighbour changes, and goes on to the next", async () => {
    const note = (text: string) => putPage(storage, { slug: "notes/n2", type: "note", title: "N2", markdown_body: `Somebody is mentioned in this note about the kickoff. ${text}`, source_id: "default" });
    await note("");
    for (const who of ["ada", "bea"]) {
      await putPage(storage, { slug: `people/${who}`, type: "person", title: who, markdown_body: who === "ada" ? "x" : "a longer stub", source_id: "default" });
      await link(`people/${who}`, "notes/n2");
    }
    const asked: string[] = [];
    const nothing: SonnetFn = async (input) => {
      asked.push(/Slug: (\S+)/.exec(input.user)![1]!);
      return fakeSonnet(JSON.stringify({ markdown: "" }))(input);
    };
    const night = () => enrichThinPhase(storage, { sonnetFn: nothing, maxPages: 1 });
    await night();
    await night();
    await night();
    expect(asked).toEqual(["people/ada", "people/bea"]);
    await note("It was in May.");
    await night();
    expect(asked).toEqual(["people/ada", "people/bea", "people/ada"]);
  });

  it("does not take an answer without the addition for an empty one, and asks three times at most", async () => {
    await putPage(storage, { slug: "notes/n3", type: "note", title: "N3", markdown_body: "Cleo is mentioned in this note about the kickoff.", source_id: "default" });
    await putPage(storage, { slug: "people/cleo", type: "person", title: "Cleo", markdown_body: "x", source_id: "default" });
    await link("people/cleo", "notes/n3");
    let calls = 0;
    let say = "{}";
    const night = () => enrichThinPhase(storage, { types: ["person"], sonnetFn: async (input) => { calls += 1; return fakeSonnet(say)(input); } });
    const waited = () => storage.engine().query(`UPDATE synth_failures SET next_eligible_at = now() WHERE isfinite(next_eligible_at)`);
    await night();
    // A day later, not at the next tick.
    await night();
    expect(calls).toBe(1);
    for (let i = 0; i < 4; i++) { await waited(); await night(); }
    expect(calls).toBe(3);
    // Another note is another question, and a good answer is used.
    await putPage(storage, { slug: "notes/n3", type: "note", title: "N3", markdown_body: "Cleo is mentioned in this note about the kickoff in May.", source_id: "default" });
    say = JSON.stringify({ markdown: "At the kickoff in May, see [[notes/n3]]." });
    expect((await night()).pagesEnriched).toBe(1);
  });

  /**
   * The draft parser pulls the widest brace-delimited span out of the model's
   * answer. Doing that with `/\{[\s\S]*\}/` restarted at every brace and
   * re-scanned the tail for a closing one, which a model that stalls mid-object
   * triggers directly: 57 ms at 12 K braces, 3.6 s at 100 K, ratio 4.0 on a
   * doubling. Taken by index instead it is the same span in one pass.
   *
   * The ceiling is loose on purpose — linear is sub-millisecond here and the
   * quadratic version needed minutes at this size.
   */
  it("parses a brace-only answer in linear time", async () => {
    await putPage(storage, { slug: "people/frank", type: "person", title: "Frank", markdown_body: "stub", source_id: "default" });
    await putPage(storage, { slug: "notes/n2", type: "note", title: "N2", markdown_body: "Frank shipped the ingest rewrite last quarter.", source_id: "default" });
    await link("people/frank", "notes/n2");

    const started = performance.now();
    const r = await enrichThinPhase(storage, { sonnetFn: fakeSonnet("{".repeat(1_000_000)) });
    const elapsed = performance.now() - started;

    // Unparseable, so nothing is written — the assertion that the parser ran
    // rather than the phase bailing before it.
    expect(r.pagesEnriched).toBe(0);
    expect(elapsed).toBeLessThan(15_000);
  }, 60_000);
});
