/**
 * Going back to an older text of a page keeps the facts, takes and dated
 * entries saved since, for the owner and for a connected app alike, and the
 * answer says which (core/revert-rows.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { getPage } from "../src/core/pages.ts";
import { revertKeepingRows } from "../src/core/revert-rows.ts";
import { parseFactsFence, renderFactsFence, type ParsedFact } from "../src/core/facts-fence.ts";
import { parseTakesFence, renderTakesFence, type ParsedFenceTake } from "../src/core/synthesis/takes-fence.ts";

const agent = { token: "t", clientId: "bot", scopes: ["read", "write"], isPublic: false, sourceId: "default", takesHolders: ["*"] };
const fact = (rowNum: number, claim: string, more: Partial<ParsedFact> = {}): ParsedFact => ({ rowNum, claim, confidence: 1, kind: "fact", active: true, ...more });
const take = (rowNum: number, claim: string): ParsedFenceTake => ({ rowNum, claim, kind: "take", holder: "world", weight: 0.5, active: true });
const page = (text: string, rows: { facts?: ParsedFact[]; takes?: ParsedFenceTake[]; dated?: string[] } = {}) => [
  `# Page\n\n${text}`,
  ...(rows.facts ? [`## Facts\n\n${renderFactsFence(rows.facts)}`] : []),
  ...(rows.takes ? [`## Takes\n\n${renderTakesFence(rows.takes)}`] : []),
  ...(rows.dated ? [`## Timeline\n\n${rows.dated.join("\n")}`] : []),
].join("\n\n") + "\n";

it("compares long tables in one pass", () => {
  const body = page("Text.", { facts: Array.from({ length: 40_000 }, (_, i) => fact(i + 1, `Fact ${i % 20_000}`)) });
  const started = performance.now();
  expect(revertKeepingRows(body, body)).toEqual({ body, saved: {} });
  expect(performance.now() - started).toBeLessThan(2_000);
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`revert keeps what was saved since (${name})`, () => {
  let db: Awaited<ReturnType<typeof open>>;
  beforeAll(async () => { db = await open(); });
  afterAll(async () => { await db.close(); });

  for (const [who, as] of [["the owner", undefined], ["a connected app", agent]] as const) {
    const at = (slug: string) => `notes/${who.split(" ").at(-1)}-${slug}`;
    const call = async (tool: string, args: Record<string, unknown>) => {
      const r = await dispatchTool(db.storage, { name: tool, arguments: args }, as ? { authInfo: as as never } : {});
      if (r.isError === true) throw new Error(r.content[0]!.text);
      return JSON.parse(r.content[0]!.text);
    };
    const bodyOf = async (slug: string) => (await getPage(db.storage, slug))!.markdown_body;
    const liveFacts = async (slug: string) => (await db.storage.engine().query<{ row_num: number; fact: string }>(
      "SELECT row_num, fact FROM entity_facts WHERE source_markdown_slug = $1 AND forgotten_at IS NULL AND valid_until IS NULL ORDER BY row_num", [slug])).rows.map((r) => [r.row_num, r.fact]);
    const events = async (slug: string) => (await db.storage.engine().query<{ event: string }>(
      "SELECT event FROM timeline_events WHERE slug = $1 ORDER BY occurred_at", [slug])).rows.map((r) => r.event);

    it(`${who}: the text goes back, rows and dated entries stay`, async () => {
      const slug = at("all");
      await call("page_put", { slug, markdown_body: page("First text.", { facts: [fact(1, "Ana leads")], dated: ["- 2026-06-01 — Kick-off"] }) });
      await call("page_put", { slug, markdown_body: page("Second text.", {
        facts: [fact(1, "Ana leads"), fact(2, "Budget is 10")], takes: [take(1, "It will ship")], dated: ["- 2026-06-01 — Kick-off", "- 2026-06-09 — Contract signed\n  by both sides"],
      }) });
      const back = await call("page_revert", { slug, version: 1 });
      expect(back).toMatchObject({ reverted: true, saved_since: { facts: [2], takes: [1], dated_entries: 1 } });
      const body = await bodyOf(slug);
      expect(body).toContain("First text.");
      expect(body).not.toContain("Second text.");
      expect(parseFactsFence(body).map((f) => [f.rowNum, f.claim])).toEqual([[1, "Ana leads"], [2, "Budget is 10"]]);
      expect(parseTakesFence(body).takes.map((t) => t.claim)).toEqual(["It will ship"]);
      expect(body).toContain("- 2026-06-09 — Contract signed\n  by both sides");
      expect(body.match(/^## Timeline$/gm)).toHaveLength(1);
      expect(await liveFacts(slug)).toEqual([[1, "Ana leads"], [2, "Budget is 10"]]);
      expect(await events(slug)).toEqual(["Kick-off", "Contract signed"]);
      // The same revert again changes nothing.
      expect((await call("page_revert", { slug, version: 1 })).reverted).toBe(false);
    });

    it(`${who}: a row only the older text has comes back, under a free number; a struck out one stays struck out`, async () => {
      const slug = at("numbers");
      await call("page_put", { slug, markdown_body: page("One.", { facts: [fact(1, "Old rule"), fact(2, "Ben tests")] }) });
      await call("page_put", { slug, markdown_body: page("Two.", { facts: [fact(1, "New rule"), fact(2, "Ben tests", { active: false })] }) });
      const back = await call("page_revert", { slug, version: 1 });
      expect(back.saved_since).toMatchObject({ facts: [1] });
      expect(parseFactsFence(await bodyOf(slug)).map((f) => [f.rowNum, f.claim, f.active])).toEqual([[1, "New rule", true], [2, "Ben tests", false], [3, "Old rule", true]]);
    });

    it(`${who}: dated entries outside a tidy timeline stay too`, async () => {
      for (const [slug, now] of [
        [at("alone"), "Two.\n\n### 2026-12-31 — Signed\nby both sides\n\n## Next\n\nMore text."],
        [at("intro"), "Two.\n\n## Timeline\n\nWhat happened so far.\n- 2026-12-31 — Signed\n  by both sides\n"],
      ] as const) {
        await call("page_put", { slug, markdown_body: "One.\n\n## Timeline\n\nThe days that count.\n- 2026-06-01 — Kick-off\n" });
        await call("page_put", { slug, markdown_body: now });
        expect((await call("page_revert", { slug, version: 1 })).saved_since).toMatchObject({ dated_entries: 1 });
        const body = await bodyOf(slug);
        expect(body).toContain("2026-12-31 — Signed");
        expect(body).toContain("by both sides");
        expect(body).not.toMatch(/Two\.|More text|What happened so far/);
        expect(body.match(/^## Timeline$/gm)).toHaveLength(1);
        expect(await events(slug)).toEqual(["Kick-off", "Signed"]);
        expect((await call("page_revert", { slug, version: 1 })).reverted).toBe(false);
      }
    });

    it(`${who}: a dated entry comes back where the timeline reads it`, async () => {
      for (const [slug, older] of [[at("level-one"), "One.\n\n# Timeline\n"], [at("level-one-same"), "One.\n\n# Timeline\n\n- 2026-12-31 — Signed\n"]] as const) {
        await call("page_put", { slug, markdown_body: older });
        await call("page_put", { slug, markdown_body: "Two.\n\n## Timeline\n\n- 2026-12-31 — Signed\n" });
        expect((await call("page_revert", { slug, version: 1 })).saved_since).toMatchObject({ dated_entries: 1 });
        expect(await bodyOf(slug)).toMatch(/^One\.\n\n# Timeline\n/);
        expect(await events(slug)).toEqual(["Signed"]);
        expect((await call("page_revert", { slug, version: 1 })).reverted).toBe(false);
      }
    });

    it(`${who}: a second row that says the same stays, under its own number`, async () => {
      const slug = at("twice");
      await call("page_put", { slug, markdown_body: page("One.", { facts: [fact(1, "Ana leads")] }) });
      await call("page_put", { slug, markdown_body: page("Two.", { facts: [fact(1, "Ana leads"), fact(2, "Ana leads")] }) });
      expect((await call("page_revert", { slug, version: 1 })).saved_since).toMatchObject({ facts: [2] });
      expect(parseFactsFence(await bodyOf(slug)).map((f) => [f.rowNum, f.claim])).toEqual([[1, "Ana leads"], [2, "Ana leads"]]);
    });

    it(`${who}: a revert with nothing saved since is the older text, word for word`, async () => {
      const slug = at("plain");
      const first = page("One.", { facts: [fact(1, "Ana leads")], dated: ["- 2026-06-01 — Kick-off"] });
      await call("page_put", { slug, markdown_body: first });
      await call("page_put", { slug, markdown_body: first.replace("One.", "Two.") });
      const back = await call("page_revert", { slug, version: 1 });
      expect(back.reverted).toBe(true);
      expect(back.saved_since).toBeUndefined();
      expect(await bodyOf(slug)).toBe(first);
    });
  }
});
