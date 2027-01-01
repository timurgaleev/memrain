/**
 * What the night wrote, for the owner to keep or undo (core/learning/learned.ts, http/admin-approvals.ts).
 * Value: protects=a new theme is listed once with how often it was opened, an undo takes it away for good and a promise
 * can be dropped there; fails_when=a theme is missing or comes back every night, an undone page is written or paid for
 * again, an edited page is deleted, or the panel lists a page of another person; why_new=only filled pages were listed;
 * seam=the model is injected, everything else runs as it is
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { handleAdminApprovals } from "../src/http/admin-approvals.ts";
import { addFact } from "../src/core/facts.ts";
import { getPage, putPage, renamePage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { patternsPhase, patternsStateKey } from "../src/core/synthesis/patterns.ts";
import { runDeepSynthPhase } from "../src/core/synthesis/deep-synth.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";

setDefaultTimeout(120_000);

interface Item { id: number; kind: string; subject: string | null; summary: string; opens: number; target: Record<string, unknown> }

for (const spec of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`written overnight (${spec.name})`, () => {
  let db: Awaited<ReturnType<typeof spec.open>>;
  const engine = () => db.storage.engine();
  beforeAll(async () => {
    db = await spec.open();
    await registerSource(engine(), { id: "person-bob", kind: "vault", pathPrefix: "/person-bob" });
    await engine().exec("INSERT INTO members (id) VALUES ('boss'), ('bob') ON CONFLICT DO NOTHING");
    await engine().exec("INSERT INTO member_sources (member_id, source_id, kind) VALUES ('bob', 'person-bob', 'mailbox') ON CONFLICT DO NOTHING");
  });
  afterAll(() => db.close());
  beforeEach(() => engine().exec("DELETE FROM pages; DELETE FROM open_loops; DELETE FROM learned_items;"));

  const theme: SonnetFn = async () => ({
    text: JSON.stringify([{ topic_slug: "deadlines", title: "Deadlines again", body: "The same worry returns.", evidence: [1, 2, 3].map((n) => `reflections/2026-06-0${n}`) }]),
    modelId: "eu.anthropic.claude-sonnet-5-5", usage: { inputTokens: 100, outputTokens: 50 },
  });
  const night = async () => {
    for (const n of [1, 2, 3]) {
      await putPage(db.storage, { slug: `chats/day-${n}`, type: "note", markdown_body: `Talk ${n}.`, source_id: "default" });
      await putPage(db.storage, { slug: `reflections/2026-06-0${n}`, type: "note", title: `Takeaway ${n}`, markdown_body: `Worried. ${Math.random()}\n\n## Sources\n- [[chats/day-${n}]]`, source_id: "default" });
    }
    await engine().query(`DELETE FROM config WHERE key = $1`, [patternsStateKey("default")]);
    return patternsPhase(db.storage, { sonnetFn: theme });
  };
  const learned = async (args: Record<string, unknown> = {}) => JSON.parse((await dispatchTool(db.storage, { name: "learned", arguments: args }, {})).content[0]!.text) as { items: Item[]; results: Array<{ outcome: string; detail?: string }> };
  const pages = async () => (await learned({ kinds: ["night_page"] })).items;
  const undoListed = (i: Item, more: object = {}) => learned({ action: "undo", ids: [i.id], versions: { [i.id]: i.target["version"] }, ...more });
  const panel = async (path: string, body?: object) => {
    const url = new URL(`http://x/admin/api/review/${path}`);
    const res = await handleAdminApprovals(new Request(url.href, body ? { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}), url, db.storage);
    return { status: res!.status, body: await res!.json() as { items: Item[]; total: number; results: Array<{ outcome: string }> } };
  };

  it("lists a new theme once, and undo removes it for good", async () => {
    expect((await night()).patternsWritten).toBe(1);
    await night();
    const listed = await pages();
    expect(listed.map((i) => [i.subject, i.summary, i.target["part"]])).toEqual([["patterns/deadlines", "Deadlines again", "theme"]]);
    expect((await undoListed(listed[0]!, { dry_run: true })).results[0]!.outcome).toBe("would_undo");
    expect((await undoListed(listed[0]!)).results[0]!.outcome).toBe("undone");
    expect(await getPage(db.storage, "patterns/deadlines")).toBeNull();
    expect((await night()).pagesHeld).toBe(1);
    expect(await getPage(db.storage, "patterns/deadlines")).toBeNull();
    expect(await pages()).toEqual([]);
  });

  it("keeps a page a person edited since, and follows a renamed one", async () => {
    await night();
    const [item] = await pages();
    await renamePage(db.storage, "patterns/deadlines", "patterns/work-deadlines", {});
    expect((await pages()).map((i) => [i.id, i.subject])).toEqual([[item!.id, "patterns/work-deadlines"]]);
    await putPage(db.storage, { slug: "patterns/work-deadlines", markdown_body: "My own words.", written_by: "operator" });
    expect((await undoListed(item!)).results[0]).toMatchObject({ outcome: "refused", detail: expect.stringContaining("edited") });
    expect((await getPage(db.storage, "patterns/work-deadlines"))?.markdown_body).toBe("My own words.");
  });

  it("undo takes away only what was listed: not a later answer, a pinned one, or a page made anew", async () => {
    const write = (title: string) => putPage(db.storage, { slug: "synthesis/what-is-late", type: "note", title, markdown_body: title, source_id: "default", written_by: "auto-think" });
    const undo = async (i: Item, dry_run = false) => (await undoListed(i, dry_run ? { dry_run } : {})).results[0]!;
    const there = async () => (await getPage(db.storage, "synthesis/what-is-late"))?.title ?? null;
    await write("First night");
    const [first] = await pages();
    await write("Second night");
    for (const dry of [true, false]) expect(await undo(first!, dry)).toMatchObject({ outcome: "refused", detail: expect.stringContaining("list it again") });
    // Another window lists the new one; the first window still holds the old one, and an app from before names none.
    const [item] = await pages();
    expect([item!.id, item!.summary]).toEqual([first!.id, "Second night"]);
    expect(await undo(first!)).toMatchObject({ outcome: "refused", detail: expect.stringContaining("list it again") });
    for (const body of [{}, { version: first!.target["version"] }]) expect((await panel("night", { action: "undo", id: first!.id, ...body })).body.results[0]).toMatchObject({ outcome: "refused", detail: expect.stringContaining("list it again") });
    expect((await learned({ action: "undo", ids: [first!.id] })).results[0]).toMatchObject({ outcome: "refused", detail: expect.stringContaining("list it again") });
    expect(await there()).toBe("Second night");
    // Seen now; but the owner pinned it.
    await engine().query(`INSERT INTO standing_questions (slug, question, pinned) VALUES ('synthesis/what-is-late', 'What is late?', true)`);
    expect(await undo(item!)).toMatchObject({ outcome: "refused", detail: expect.stringContaining("pinned") });
    await engine().query(`UPDATE standing_questions SET pinned = false WHERE slug = 'synthesis/what-is-late'`);
    // The same name and number of versions, but another page.
    await engine().query(`UPDATE page_versions SET written_at = written_at + interval '1 minute' WHERE slug = 'synthesis/what-is-late' AND version_n = 1`);
    expect((await undo(item!)).outcome).toBe("refused");
    await engine().query(`UPDATE page_versions SET written_at = written_at - interval '1 minute' WHERE slug = 'synthesis/what-is-late' AND version_n = 1`);
    expect((await panel("night", { action: "undo", id: item!.id, version: item!.target["version"] })).body.results[0]!.outcome).toBe("undone");
    expect(await there()).toBeNull();
    await engine().query(`DELETE FROM standing_questions WHERE slug = 'synthesis/what-is-late'`);
  });

  it("the same undo sent twice at once acts once, for a fact and for a filled page", async () => {
    const fact = (await addFact(db.storage, { entity_slug: "people/kim-example", fact: "Kim-example moved", written_by: "facts-extract" })).id;
    await putPage(db.storage, { slug: "people/lee-example", type: "person", markdown_body: "Lee-example.", source_id: "default" });
    await putPage(db.storage, { slug: "people/lee-example", type: "person", markdown_body: "Lee-example. Sings.", source_id: "default", written_by: "enrichment" });
    const ids = (await learned({ kinds: ["fact_added", "page_filled"] })).items.map((i) => i.id);
    expect(ids).toHaveLength(2);
    const both = await Promise.all([learned({ action: "undo", ids }), learned({ action: "undo", ids })]);
    for (const n of [0, 1]) expect(both.map((b) => b.results[n]!.outcome).filter((o) => o === "undone")).toHaveLength(1);
    expect((await engine().query<{ gone: boolean }>(`SELECT forgotten_at IS NOT NULL AS gone FROM entity_facts WHERE id = $1`, [fact])).rows[0]!.gone).toBe(true);
    expect((await getPage(db.storage, "people/lee-example"))?.markdown_body).toBe("Lee-example.");
    expect((await engine().query(`SELECT 1 FROM page_versions WHERE slug = 'people/lee-example'`)).rows).toHaveLength(3);
  });

  it("counts how often connected apps opened a page", async () => {
    await night();
    await pages();
    const get = (args: Record<string, unknown>, name = "page_get") => dispatchTool(db.storage, { name, arguments: args }, {});
    const opens = async () => (await pages()).find((p) => p.target["slug"] === "patterns/deadlines")!.opens;
    await get({ slug: "patterns/deadlines" });
    await get({ slug: "patterns/deadlines" });
    expect(await opens()).toBe(2);
    // The next part of the same page is not another opening.
    await get({ slug: "patterns/deadlines", offset: 1, max_bytes: 1000 });
    await get({ id: "patterns/deadlines#1" }, "fetch");
    expect(await opens()).toBe(2);
    await get({ slugs: ["patterns/deadlines"] });
    expect(await opens()).toBe(3);
    // A set that fills up before this page comes back without it.
    await putPage(db.storage, { slug: "notes/long", type: "note", title: "Long", markdown_body: "word ".repeat(9_000), source_id: "default" });
    await engine().query(`UPDATE pages SET markdown_body = repeat('word ', 9000) WHERE slug = 'patterns/deadlines'`);
    const set = JSON.parse((await get({ slugs: ["notes/long", "patterns/deadlines"] })).content[0]!.text) as { pages: unknown[] };
    expect(set.pages).toHaveLength(1);
    expect(await opens()).toBe(3);
  });

  it("does not pay again for an answer the person removed", async () => {
    let calls = 0;
    const answer: SonnetFn = async () => { calls += 1; return { text: JSON.stringify({ answer: `Answer ${calls}.`, citations: [], gaps: [] }), modelId: "eu.anthropic.claude-sonnet-5-5", usage: { inputTokens: 100, outputTokens: 50 } }; };
    const ask = () => runDeepSynthPhase(db.storage, { questions: ["Who owns billing?"], sonnetFn: answer, pagesFn: async () => [{ chunkId: "c", documentId: "d", sourcePath: "page://notes/a", title: null, content: `Anna ${Math.random()}`, score: 1, intent: "topic" } as never], persistSourceId: "default" });
    await ask();
    const [item] = await pages();
    expect(item!.target["part"]).toBe("answer");
    await undoListed(item!);
    expect((await ask()).questionsAsked).toBe(0);
    expect(calls).toBe(1);
  });

  it("lists a promise found in the last week, and undo drops it", async () => {
    const promise = (source: string, key: string, days: number, detector = "llm_extract") => engine().query(
      `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, summary, opened_at, last_activity_at)
       VALUES ($1, $2, 'commitment_owed_by_me', $4, 'mail', 'Send the offer ' || $2, now() - make_interval(days => $3::int), now())`, [source, key, days, detector]);
    await promise("default", "new", 1);
    await promise("default", "old", 20);
    await promise("default", "typed", 1, "manual");
    await promise("person-bob", "bobs", 1);
    const listed = (await panel("night")).body;
    expect(listed.items.map((i) => [i.kind, i.summary])).toEqual([["promise_found", "Send the offer new"]]);
    expect((await panel("night", { action: "undo", id: listed.items[0]!.id })).body.results[0]!.outcome).toBe("undone");
    expect((await engine().query<{ status: string }>(`SELECT status FROM open_loops WHERE dedup_key = 'new'`)).rows[0]!.status).toBe("dropped");
    expect((await panel("night")).body).toMatchObject({ items: [], total: 0 });
  });

  it("shows the panel at most 15 of the owner's own, and answers only what it lists", async () => {
    for (let n = 0; n < 17; n++) await putPage(db.storage, { slug: `patterns/theme-${n}`, type: "note", title: `Theme ${n}`, markdown_body: "x", source_id: "default", written_by: "patterns" });
    await putPage(db.storage, { slug: "person-bob/patterns/his", type: "note", title: "His", markdown_body: "x", source_id: "person-bob", written_by: "patterns" });
    const { body } = await panel("night");
    expect([body.items.length, body.total]).toEqual([15, 17]);
    expect(JSON.stringify(body)).not.toContain("His");
    await learned({ kinds: ["night_page"] });
    const his = (await engine().query<{ id: number }>(`SELECT id::int AS id FROM learned_items WHERE source_id = 'person-bob'`)).rows[0]!.id;
    expect((await panel("night", { action: "undo", id: his })).body.results[0]!.outcome).toBe("not_found");
    expect((await panel("night", { action: "keep", id: body.items[0]!.id })).body.results[0]!.outcome).toBe("kept");
    expect((await panel("night")).body.total).toBe(16);
    expect((await panel("night", { action: "nuke", id: 1 })).status).toBe(400);
  });
});
