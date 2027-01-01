/** The kinds of pages (core/kinds.ts, migration 288): the list, who uses it, and what it must never do. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { duplicateTypes } from "../src/core/entity-duplicates.ts";
import { ELIGIBLE_TYPES as EVENT_TYPES } from "../src/core/chronicle/eligibility.ts";
import { EXTRACTION_ELIGIBLE_TYPES } from "../src/core/facts-extract.ts";
import { buildGazetteer } from "../src/core/gazetteer.ts";
import { findExperts } from "../src/core/insights.ts";
import { DEFAULT_KINDS, expertTypes, forgetKinds, inferPageType, KNOWN_PAGE_TYPES, namedTypes, pageKinds } from "../src/core/kinds.ts";
import { applyKindChanges, planKindChanges, suggestKinds, type KindActor, type KindChange } from "../src/core/kinds-change.ts";
import { addLink } from "../src/core/links.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { mirrorPage } from "../src/core/page-index.ts";
import { applyRetype } from "../src/core/page-retype.ts";
import { getPage, listPages, putPage } from "../src/core/pages.ts";
import { anchorTypes, namedEntity } from "../src/core/search/entity-anchor.ts";
import { searchExact } from "../src/core/search/exact.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { revertLaterThan } from "./helpers/migrations.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

let storage: Storage;
let engine: Engine;
let close: () => Promise<void>;

beforeAll(async () => {
  // The Postgres run takes Postgres, every other one the built-in database.
  ({ storage, close } = await storageEngines(process.env["MEMRAIN_TEST_POSTGRES_URL"]).at(-1)!.open());
  engine = storage.engine();
});
afterAll(() => close());
beforeEach(async () => {
  await engine.query("DELETE FROM page_kinds");
  await engine.query("DELETE FROM pages");
  await engine.query("DELETE FROM ingest_log");
  forgetKinds(engine);
});

const kind = async (name: string, more: { nature?: string; expert?: boolean; folders?: string[]; aliases?: string[] } = {}) => {
  await engine.query(
    `INSERT INTO page_kinds (name, label_one, label_many, nature, expert, folders, aliases) VALUES ($1, $1, $1 || 's', $2, $3, $4::text[], $5::text[])`,
    [name, more.nature ?? "page", more.expert ?? false, more.folders ?? [], more.aliases ?? []]);
  forgetKinds(engine);
};
const put = (slug: string, more: Record<string, unknown> = {}) => putPage(storage, { slug, title: slug.split("/").at(-1)!, markdown_body: "Some text.", ...more });

describe("a brain that added no kind", () => {
  // Value: protects=the update changes nothing by itself; fails_when=a list moves with the move into kinds.ts;
  // why_new=six files held their own list; seam=none
  it("has the lists it had before", async () => {
    const kinds = await pageKinds(engine);
    expect(kinds).toBe(DEFAULT_KINDS);
    expect(KNOWN_PAGE_TYPES).toEqual(["concept", "person", "company", "meeting", "idea", "journal", "note", "email", "event", "diary", "decision", "task", "source"]);
    expect(expertTypes(kinds)).toEqual(["person", "company"]);
    expect(namedTypes(kinds)).toEqual(["person", "company"]);
    expect(anchorTypes(kinds)).toEqual(["person", "company", "organization", "project"]);
    expect(duplicateTypes(kinds)).toEqual(["person", "company", "organization"]);
    const folders = Object.fromEntries([...kinds.byFolder].map(([f, k]) => [f, k.name]));
    expect(folders).toEqual({
      people: "person", person: "person", persons: "person", companies: "company", company: "company", orgs: "company", org: "company",
      meetings: "meeting", meeting: "meeting", ideas: "idea", idea: "idea", journal: "journal", journals: "journal", notes: "note", note: "note",
      emails: "email", email: "email", events: "event", event: "event", decisions: "decision", decision: "decision", tasks: "task", task: "task",
      concepts: "concept", concept: "concept", sources: "source", source: "source", "life/events": "event", "life/diary": "diary",
    });
  });
});

describe("an added kind", () => {
  it("is taken by name, by another word and by folder, and an unknown word is refused with the list", async () => {
    await expect(put("x/a", { type: "contract" })).rejects.toThrow(/no kind of page is called "contract"/);
    await kind("contract", { folders: ["contracts", "work/deals"], aliases: ["agreement"] });
    await put("x/a", { type: "contract" });
    await put("x/b", { type: "Agreement" });
    await put("contracts/c");
    await put("work/deals/2026/d");
    await put("work/other");
    const type = async (slug: string) => (await getPage(storage, slug))!.type;
    expect(await Promise.all(["x/a", "x/b", "contracts/c", "work/deals/2026/d", "work/other"].map(type))).toEqual(["contract", "contract", "contract", "contract", "note"]);
    const refused = await put("x/e", { type: "peson" }).catch((e: unknown) => e as { suggestion?: string });
    expect((refused as { suggestion?: string }).suggestion).toContain("source, contract");
  });

  it("is found with all its words, by any of them", async () => {
    await kind("contract", { aliases: ["agreement"] });
    await put("x/a", { type: "contract", markdown_body: "signed in Bergen" });
    await put("x/b", { type: "agreement", allowAdHocType: true, markdown_body: "signed in Bergen" });
    await put("x/c", { markdown_body: "signed in Bergen" });
    for (const type of ["contract", "agreement"]) {
      expect((await listPages(storage, { type, includeBody: false })).map((p) => p.slug).sort()).toEqual(["x/a", "x/b"]);
      expect((await searchExact(storage, "signed in Bergen", { type })).hits.map((h) => h.slug).sort()).toEqual(["x/a", "x/b"]);
    }
  });

  it("counts as a person, a company or a thing where it says so, and nowhere when it is only a page", async () => {
    await kind("supplier", { nature: "company", expert: true });
    await kind("project", { nature: "thing" });
    await kind("contract");
    await put("s/nordwerk", { type: "supplier", title: "Nordwerk Metall" });
    await put("p/lighthouse", { type: "project", title: "Lighthouse Rebuild" });
    await put("c/frame", { type: "contract", title: "Frame Agreement" });
    await put("x/a", {});
    for (const target_slug of ["s/nordwerk", "p/lighthouse", "c/frame"]) await addLink(storage, { source_slug: "x/a", target_slug, type: "mentions" });
    expect((await buildGazetteer(storage, "x/a")).map((e) => e.slug).sort()).toEqual(["p/lighthouse", "s/nordwerk"]);
    expect(await namedEntity(engine, "what does Nordwerk Metall sell")).toBe("s/nordwerk");
    expect(await namedEntity(engine, "where is the Frame Agreement")).toBeNull();
    expect((await findExperts(storage, { topic: "text" })).map((e) => e.slug)).toEqual([]);
    expect(duplicateTypes(await pageKinds(engine))).toEqual(["person", "company", "supplier", "organization"]);
    // The old word for a company counts as one only while nobody said what it is.
    await kind("club", { aliases: ["organization"] });
    expect(duplicateTypes(await pageKinds(engine))).toEqual(["person", "company", "supplier"]);
  });
});

describe("what a kind can never do", () => {
  it("the database itself refuses a row that takes over diary or journal", async () => {
    for (const name of ["diary", "journal"]) await expect(kind(name)).rejects.toThrow();
    await expect(kind("log", { aliases: ["journal"] })).rejects.toThrow();
  });

  it("never turns a diary page into something else by its folder", async () => {
    await kind("story", { folders: ["life"] });
    const kinds = await pageKinds(engine);
    expect([inferPageType("life/diary/2026-01-01", kinds), inferPageType("life/trips/x", kinds)]).toEqual(["diary", "story"]);
  });

  // Value: protects=money; fails_when=a paid reader takes its types from the editable list; why_new=the list is editable now; seam=none
  it("never makes a paid reader read more: their lists are fixed", async () => {
    await kind("contract");
    expect(EXTRACTION_ELIGIBLE_TYPES).not.toContain("contract");
    expect(EVENT_TYPES).not.toContain("contract");
  });
});

// Value: protects=the kinds people wrote; fails_when=the down file drops them; why_new=new table; seam=none
it("migration 288 is not undone while kinds are on the list, and says what to do", async () => {
  const db = await storageEngines(process.env["MEMRAIN_TEST_POSTGRES_URL"]).at(-1)!.open();
  const e = db.storage.engine();
  try {
    await revertLaterThan(e, 288);
    await e.query("INSERT INTO page_kinds (name, label_one, label_many, nature) VALUES ('contract', 'Contract', 'Contracts', 'page')");
    await expect(revertMigration(e, 288)).rejects.toThrow(/write them down .* then run this again/);
    expect((await e.query("SELECT name FROM page_kinds")).rows).toEqual([{ name: "contract" }]);
    await e.query("DELETE FROM page_kinds");
    await revertMigration(e, 288);
    await runMigrations(e);
  } finally {
    await db.close();
  }
});

const OWNER: KindActor = { sources: ["default"], remote: false, who: "owner" };
const change = async (changes: KindChange[], actor = OWNER) => applyKindChanges(engine, changes, actor, (await planKindChanges(engine, changes, actor)).plan_hash);
const refusal = (changes: unknown[]) => planKindChanges(engine, changes as KindChange[], OWNER).then(() => "allowed", (e: Error) => e.message);
const typeOf = async (slug: string) => (await getPage(storage, slug))!.type;

describe("changing the kinds", () => {
  it("shows first, then moves the plain notes of the folder and nothing else, without touching their text or date", async () => {
    await put("contracts/a");
    await put("contracts/b");
    await put("contracts/people", { type: "person" });
    await put("notes/c");
    await engine.query("UPDATE pages SET updated_at = '2020-01-01' WHERE slug LIKE 'contracts/%'");
    const before = (await engine.query<{ n: number }>("SELECT count(*)::int AS n FROM page_versions")).rows[0]!.n;
    const changes: KindChange[] = [{ op: "add", one: "Contract", folders: ["contracts"], move_pages: true }];
    const shown = await planKindChanges(engine, changes, OWNER);
    expect(shown.changes[0]!.kind).toMatchObject({ name: "contract", one: "Contract", many: "Contracts", nature: "page", expert: false });
    expect(shown.moves).toEqual([{ name: "contract", from: "folders", pages: 2, now: 2, examples: [{ slug: "contracts/a", title: "a" }, { slug: "contracts/b", title: "b" }] }]);
    expect(await typeOf("contracts/a")).toBe("note");
    await applyKindChanges(engine, changes, OWNER, shown.plan_hash);
    expect(await Promise.all(["contracts/a", "contracts/b", "contracts/people", "notes/c"].map(typeOf))).toEqual(["contract", "contract", "person", "note"]);
    const after = await engine.query<{ d: string }>("SELECT DISTINCT updated_at::date::text AS d FROM pages WHERE slug LIKE 'contracts/%'");
    expect(after.rows).toEqual([{ d: "2020-01-01" }]);
    expect((await engine.query<{ n: number }>("SELECT count(*)::int AS n FROM page_versions")).rows[0]!.n).toBe(before);
    expect((await engine.query<{ t: string }>("SELECT source_type AS t FROM ingest_log ORDER BY id")).rows.map((r) => r.t)).toEqual(["page-retype", "page-kinds"]);
  });

  // Value: protects=moving pages costs nothing; fails_when=the type gets into the text that is embedded or into the hash
  // that decides it; why_new=first bulk change of types from the panel; seam=none
  it("never embeds a moved page again, neither then nor when the page is indexed next", async () => {
    let paid = 0;
    const index = async () => {
      const page = (await getPage(storage, "contracts/a"))!;
      await mirrorPage(storage, { slug: page.slug, title: page.title, markdown_body: page.markdown_body, content_hash: page.content_hash, source_id: "default" },
        { remote: false, embedFn: async (text) => { paid++; return deterministicEmbed(text); } });
    };
    const stored = async () => (await engine.query("SELECT e.chunk_id, e.input_hash, e.vector::text AS v FROM embeddings e ORDER BY 1")).rows;
    await put("contracts/a", { markdown_body: "The contract with the supplier runs for three years and ends with a notice of six months." });
    await index();
    const before = [paid, await stored()];
    expect(paid).toBeGreaterThan(0);
    await change([{ op: "add", one: "Contract", folders: ["contracts"], move_pages: true }]);
    expect(await typeOf("contracts/a")).toBe("contract");
    await index();
    expect([paid, await stored()]).toEqual(before);
  });

  // Value: protects=a person gets what they were shown, all of it or nothing; fails_when=the hash is not checked or a
  // step runs outside the transaction; why_new=first bulk change of types from the panel; seam=none
  it("refuses a preview that is out of date, and does nothing when one of several changes is wrong", async () => {
    await put("contracts/a");
    const changes: KindChange[] = [{ op: "add", one: "Contract", folders: ["contracts"], move_pages: true }];
    const shown = await planKindChanges(engine, changes, OWNER);
    await put("contracts/b");
    await expect(applyKindChanges(engine, changes, OWNER, shown.plan_hash)).rejects.toThrow(/changed since the preview/);
    expect(await refusal([...changes, { op: "add", one: "Deal", folders: ["contracts"] }])).toContain('"contracts" already belongs to the kind "Contract"');
    expect([(await pageKinds(engine)).list.length, await typeOf("contracts/a")]).toEqual([KNOWN_PAGE_TYPES.length, "note"]);
  });

  // Value: protects=what is done is what was shown; fails_when=the plan names pages and not their state, or the write trusts
  // the plan; why_new=an edit between preview and apply passed; seam=the page changes between reading and writing
  it("does nothing when a page it showed was edited, or got another kind in the last moment", async () => {
    await put("contracts/a", { title: "Draft" });
    await put("contracts/b");
    const changes: KindChange[] = [{ op: "add", one: "Contract", folders: ["contracts"], move_pages: true }];
    const shown = await planKindChanges(engine, changes, OWNER);
    await put("contracts/a", { title: "Final", markdown_body: "Another text." });
    await expect(applyKindChanges(engine, changes, OWNER, shown.plan_hash)).rejects.toThrow(/changed since the preview/);
    for (const meanwhile of ["UPDATE pages SET type = 'person' WHERE slug = 'contracts/b'", "UPDATE pages SET deleted_at = now() WHERE slug = 'contracts/b'"]) {
      const match = (slug: string) => engine.query<{ slug: string; type: string; generation: string }>("SELECT slug, type, generation::text AS generation FROM pages WHERE slug = $1", [slug]).then((r) => r.rows[0]!);
      const matches = [await match("contracts/a"), await match("contracts/b")];
      await engine.query(meanwhile);
      await expect(applyRetype(engine, { to: "contract", matches, byType: [], refusal: null }, "test")).rejects.toThrow(/changed since/);
      expect(await typeOf("contracts/a")).toBe("note");
      await engine.query("UPDATE pages SET type = 'note', deleted_at = NULL WHERE slug = 'contracts/b'");
    }
    expect((await engine.query("SELECT 1 FROM ingest_log WHERE source_type = 'page-retype'")).rows).toEqual([]);
  });

  it("moves the notes of a folder and the pages with another word apart, each with its own count", async () => {
    await change([{ op: "add", one: "Contract", aliases: ["deal"] }]);
    await put("contracts/a");
    await put("archive/old", { type: "deal" });
    const folders: KindChange[] = [{ op: "change", name: "contract", folders: ["contracts"], move_pages: true }];
    expect((await planKindChanges(engine, folders, OWNER)).moves.map((m) => [m.from, m.pages, m.examples.map((e) => e.slug)])).toEqual([["folders", 1, ["contracts/a"]]]);
    await engine.query("UPDATE pages SET type = 'deal' WHERE slug = 'archive/old'");
    await change(folders);
    expect(await Promise.all(["contracts/a", "archive/old"].map(typeOf))).toEqual(["contract", "deal"]);
    const words: KindChange[] = [{ op: "change", name: "contract", move_words: true }];
    expect((await planKindChanges(engine, words, OWNER)).moves.map((m) => [m.from, m.pages, m.examples.map((e) => e.slug)])).toEqual([["words", 1, ["archive/old"]]]);
    await change(words);
    expect(await typeOf("archive/old")).toBe("contract");
  });

  it("moves at most 2,000 pages in one go, over all its kinds, and says what is left of each", async () => {
    await engine.query(`INSERT INTO pages (slug, type, title, markdown_body, content_hash, source_id)
      SELECT f || '/' || lpad(g::text, 5, '0'), 'note', 'x', 'x', md5(f || g), 'default' FROM unnest(ARRAY['deals', 'offers', 'quotes']) f, generate_series(1, 1500) g`);
    const changes = ["Deal", "Offer", "Quote"].map((one): KindChange => ({ op: "add", one, folders: [`${one.toLowerCase()}s`], move_pages: true }));
    const shown = await planKindChanges(engine, changes, OWNER);
    expect(shown.moves.map((m) => [m.name, m.pages, m.now, m.examples.length])).toEqual([["deal", 1500, 1500, 5], ["offer", 1500, 500, 5], ["quote", 1500, 0, 5]]);
    await applyKindChanges(engine, changes, OWNER, shown.plan_hash);
    expect((await engine.query("SELECT type, count(*)::int AS n FROM pages GROUP BY 1 ORDER BY 1")).rows).toEqual([{ type: "deal", n: 1500 }, { type: "note", n: 2500 }, { type: "offer", n: 500 }]);
  });

  it("another nature brings its own answer to who knows about a topic, unless one is given", async () => {
    await change([{ op: "add", one: "Adviser", nature: "person" }]);
    const expert = async () => (await pageKinds(engine)).byWord.get("adviser")!.expert;
    expect(await expert()).toBe(true);
    await change([{ op: "change", name: "adviser", nature: "page" }]);
    expect(await expert()).toBe(false);
    await change([{ op: "change", name: "adviser", nature: "person", expert: false }]);
    await change([{ op: "change", name: "adviser", nature: "person", one: "Advisor" }]);
    expect(await expert()).toBe(false);
  });

  it("keeps diary, journal and the product's own words and folders out of reach", async () => {
    for (const c of [
      { op: "add", one: "Diary" }, { op: "add", one: "Log", aliases: ["journal"] }, { op: "change", name: "diary", one: "Story" }, { op: "remove", name: "journal" },
      { op: "add", one: "Log", folders: ["journal/2026"] }, { op: "add", one: "Log", folders: ["life/diary"] }, { op: "add", one: "Log", folders: ["Life/Diary/2026"] },
      { op: "add", one: "Log", folders: ["diary"] },
    ]) expect([c, /private/.test(await refusal([c]))]).toEqual([c, true]);
    for (const word of [...EXTRACTION_ELIGIBLE_TYPES, ...EVENT_TYPES, "atom", "connector-mail", "github-issue"]) expect([word, await refusal([{ op: "add", one: word }])]).not.toEqual([word, "allowed"]);
    for (const f of ["voicenotes", "wiki/agents/x", "synthesis", "../x", "a/b/c/d/e"]) expect([f, await refusal([{ op: "add", one: "Log", folders: [f] }])]).not.toEqual([f, "allowed"]);
  });

  it("lets a built-in kind be renamed and nothing more", async () => {
    await change([{ op: "change", name: "company", one: "Organisation" }]);
    expect((await pageKinds(engine)).list.find((k) => k.name === "company")).toMatchObject({ one: "Organisation", many: "Organisations", folders: ["companies", "company", "orgs", "org"], expert: true });
    for (const more of [{ folders: ["clients"] }, { aliases: ["client"] }, { nature: "page" }, { move_pages: true }]) {
      expect(await refusal([{ op: "change", name: "meeting", ...more }])).toContain("comes with Memrain");
    }
    expect(await refusal([{ op: "remove", name: "person" }])).toContain("comes with Memrain");
  });

  it("removing a kind says how many pages keep the word, and leaves them", async () => {
    await change([{ op: "add", one: "Contract" }]);
    await put("x/a", { type: "contract" });
    const shown = await planKindChanges(engine, [{ op: "remove", name: "contract" }], OWNER);
    expect(shown.changes[0]!.pages_left).toBe(1);
    await change([{ op: "remove", name: "contract" }]);
    expect(await typeOf("x/a")).toBe("contract");
  });

  it("counts and moves only what the person may change: no other source, no private page", async () => {
    await engine.query("INSERT INTO sources (id, kind, path_prefix) VALUES ('zoe', 'other', 'zoe-space') ON CONFLICT (id) DO NOTHING");
    await put("contracts/a");
    await put("contracts/zoe-1", { source_id: "zoe" });
    await put("contracts/private", { type: "diary" });
    const changes: KindChange[] = [{ op: "add", one: "Contract", folders: ["contracts"], move_pages: true }];
    expect((await planKindChanges(engine, changes, OWNER)).moves[0]!.pages).toBe(1);
    await change(changes);
    expect(await Promise.all(["contracts/zoe-1", "contracts/private"].map(typeOf))).toEqual(["note", "diary"]);
  });
});

describe("what is offered", () => {
  it("names a folder of five notes that no kind covers, and the ready kinds, and skips what the person may not change", async () => {
    await engine.query("INSERT INTO sources (id, kind, path_prefix) VALUES ('zoe', 'other', 'zoe-space') ON CONFLICT (id) DO NOTHING");
    for (let i = 0; i < 5; i++) {
      await put(`contracts/c${i}`);
      await put(`case-studies/c${i}`);
      await put(`folders/docs/policies/p${i}`);
      await put(`notes/n${i}`);
      await put(`layoffs/l${i}`, { source_id: "zoe" });
      if (i < 4) await put(`few/f${i}`);
    }
    const offered = await suggestKinds(engine, OWNER);
    expect(offered.filter((s) => s.from === "folder").map((s) => [s.kind.name, s.kind.one, s.kind.folders[0], s.pages])).toEqual([
      ["case-study", "Case study", "case-studies", 5], ["contract", "Contract", "contracts", 5], ["policy", "Policy", "folders/docs/policies", 5]]);
    expect(offered.filter((s) => s.from === "ready").map((s) => s.kind.name)).toEqual(["customer", "supplier", "competitor"]);
    expect(JSON.stringify(offered)).not.toContain("layoff");
  });
});
