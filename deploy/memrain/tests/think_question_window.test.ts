import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { putPage } from "../src/core/pages.ts";
import { runThink } from "../src/core/synthesis/think.ts";
import { runTakeMutation } from "../src/core/synthesis/takes-write-page.ts";
import * as hybrid from "../src/core/search/hybrid.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";

const model: SonnetFn = async () => ({ text: '{"answer":"No dated evidence.","citations":[],"gaps":[]}', modelId: "eu.anthropic.claude-sonnet-4-6", usage: { inputTokens: 10, outputTokens: 10 } });
for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`think date window ${engine.name}`, () => {
  let db: Awaited<ReturnType<typeof engine.open>>;
  beforeAll(async () => { db = await engine.open(); });
  afterAll(async () => { await db.close(); });
  for (const [question, day] of [
    ["What happened on 2026-02-28?", "2026-02-28"],
    ["What happened 2026-02-30?", undefined],
    ["Compare 2026-02-28 and 2026-03-01", undefined],
    ...["since", "after", "before", "until", "from", "by", "between"].map(p => [`What happened ${p} 2026-02-28?`, undefined]),
  ]) it(`bounds only an unambiguous day: ${question}`, async () => {
    const search = spyOn(hybrid, "hybridSearch").mockResolvedValue([]);
    try {
      const result = await runThink(db.storage, { fenceOwnerOnly: false, question: question!, sonnetFn: model });
      const opts = search.mock.calls[0]![2]!;
      if (typeof opts === "number") throw new Error("Expected structured search options");
      expect([opts.since, opts.until]).toEqual([day, day]);
      expect((result as unknown as Record<string, unknown>).window_source).toBe(day ? "question" : undefined);
    } finally { search.mockRestore(); }
  });
  it("keeps explicit bounds and reports excerpt truncation", async () => {
    const search = spyOn(hybrid, "hybridSearch").mockResolvedValue([{
      chunkId: "chunk", documentId: "doc", sourcePath: "notes/long.md", title: "Long", content: "Evidence. ".repeat(1500), score: 1, intent: "topic",
    }]);
    try {
      const result = await runThink(db.storage, { fenceOwnerOnly: false, question: "What happened 2026-02-28?", since: "2026-01-01", until: "2026-12-31", sonnetFn: model });
      expect(search.mock.calls[0]![2]).toMatchObject({ since: "2026-01-01", until: "2026-12-31" });
      expect(result).toMatchObject({ window_source: "explicit", evidence_truncated: true });
    } finally { search.mockRestore(); }
  });
  it("keeps the inferred day on graph evidence and reports graph excerpts", async () => {
    for (const [name, date] of [["matching", "2026-02-28"], ["later", "2026-03-01"], ["undated", undefined]]) {
      await putPage(db.storage, { slug: `notes/${name}`, markdown_body: `${name} evidence. `.repeat(200), compiled_truth: date ? { date } : {} });
    }
    let prompt = "";
    const result = await runThink(db.storage, { fenceOwnerOnly: false, question: "What happened 2026-02-28?", anchors: ["notes/matching", "notes/later", "notes/undated"], pagesFn: async () => [], sonnetFn: async req => { prompt = req.user; return model(req); } });
    expect(prompt).toContain("matching evidence");
    expect(prompt).not.toContain("later evidence");
    expect(prompt).not.toContain("undated evidence");
    expect(result).toMatchObject({ pagesGathered: 1, window_source: "question", evidence_truncated: true });
  });

  it("a month asked about reads every day of it, on graph evidence too", async () => {
    let prompt = "";
    const ask = async (question: string) => runThink(db.storage, { fenceOwnerOnly: false, question, anchors: ["notes/matching", "notes/later"], pagesFn: async () => [], sonnetFn: async req => { prompt = req.user; return model(req); } });
    expect(await ask("What happened in February 2026?")).toMatchObject({ window_source: "question", window: { since: "2026-02-01", until: "2026-02-28" } });
    expect(prompt).toContain("matching evidence");
    expect(prompt).not.toContain("later evidence");
  });

  // Value: protects=an explicit until keeps later graph pages and later takes out of the prompt;
  // fails_when=the anchor-subgraph or take gather ignores the window (only the hybrid pages honoured it); why_new=no test passed until with anchors or takes; seam=none
  it("bounds graph evidence and takes by an explicit until", async () => {
    const actor = { principal: "operator" };
    for (const [slug, claim] of [["notes/zeta-old", "zeta take early"], ["notes/zeta-new", "zeta take late"]] as const) {
      await putPage(db.storage, { slug, markdown_body: `${slug} graph evidence.` });
      await runTakeMutation(db.storage, { slug, expectedVersion: 1, actor, mutation: { op: "add", claim, kind: "prediction", holder: "world" } });
    }
    const e = db.storage.engine();
    await e.query("UPDATE pages SET updated_at = '2025-06-01T00:00:00Z' WHERE slug = 'notes/zeta-old'");
    await e.query("UPDATE synth_takes SET generated_at = '2025-06-01T00:00:00Z' WHERE claim_text = 'zeta take early'");
    let prompt = "";
    await runThink(db.storage, { fenceOwnerOnly: false, question: "zeta take", until: "2025-12-31", anchors: ["notes/zeta-old", "notes/zeta-new"], pagesFn: async () => [],
      sonnetFn: async req => { prompt = req.user; return model(req); } });
    expect(prompt).toContain("notes/zeta-old graph evidence");
    expect(prompt).toContain("zeta take early");
    expect(prompt).not.toContain("notes/zeta-new graph evidence");
    expect(prompt).not.toContain("zeta take late");
  });

  // Value: protects=a graph page written after until stays out even when its content date is backdated;
  // fails_when=the graph gather bounds only the mirror's effective date; why_new=the case above never backdated a mirror; seam=none
  it("keeps a backdated graph page written after until out", async () => {
    await putPage(db.storage, { slug: "notes/eta-backdated", markdown_body: "eta backdated graph evidence." });
    await putPage(db.storage, { slug: "notes/eta-old", markdown_body: "eta old graph evidence." });
    const e = db.storage.engine();
    await e.query("UPDATE pages SET updated_at = '2025-06-01T00:00:00Z' WHERE slug = 'notes/eta-old'");
    // The page was written now, but its search mirror claims a 2025 content date.
    await e.query(`INSERT INTO documents (id, source_path, source_id, frontmatter, effective_date)
                   VALUES ('doc-eta-backdated', 'page://notes/eta-backdated', 'default', '{}'::jsonb, '2025-03-01T00:00:00Z')`);
    let prompt = "";
    await runThink(db.storage, { fenceOwnerOnly: false, question: "eta", until: "2025-12-31", anchors: ["notes/eta-backdated", "notes/eta-old"], pagesFn: async () => [],
      sonnetFn: async req => { prompt = req.user; return model(req); } });
    expect(prompt).toContain("eta old graph evidence");
    expect(prompt).not.toContain("eta backdated graph evidence");
  });

});
