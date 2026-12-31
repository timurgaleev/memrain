/**
 * Typed facts (MEMRAIN_FACT_TYPES=1, off by default): the wider slot
 * vocabulary with scoped lead/vendor, the wider change cue (corrections),
 * slot history ("who led X before") in entity_facts, entity_recall and the
 * query facts block, the dedup veto for names, versions and paths, the
 * entity-key terms of the query facts block, and the read-only preview.
 * With the setting off every one of them behaves as before.
 * Value: protects=deploying typed facts changes nothing until the setting is on, and with it on a changed slot reads
 * as a dated history; fails_when=a typed slot is stored with the setting off, a correction does not end the old value,
 * the history drops a stint, two facts that differ in a name merge, or the preview writes.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { addFact, listFacts } from "../src/core/facts.ts";
import {
  buildSlotHistory, CUE_TEXT_CHARS, deriveSlotEnds, normalizeSlot, TYPED_CHANGE_CUE, type SlotRow,
} from "../src/core/fact-slots.ts";
import { classifyFactType, slotHistoryDimensions } from "../src/core/fact-slot-history.ts";
import { claimsDiverge } from "../src/core/fact-divergence.ts";
import { tagSlots, FACT_TYPE_SLOT_TAG_SYSTEM, SLOT_TAG_SYSTEM } from "../src/core/fact-slot-tagging.ts";
import { matchQueryFacts } from "../src/core/facts-query-match.ts";
import { previewFactTypes } from "../src/core/fact-types-preview.ts";
import { putPage } from "../src/core/pages.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { runFacts } from "../src/commands/facts.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";

const ACME = "companies/acme-example";
const on = () => { process.env.MEMRAIN_FACT_TYPES = "1"; };
const off = () => { delete process.env.MEMRAIN_FACT_TYPES; };
afterEach(off);

describe("typed slot vocabulary", () => {
  it("is off by default: only location, employer and role are kept", () => {
    expect(normalizeSlot("team", "Platform", ACME)).toBeNull();
    expect(normalizeSlot("lead", "Bob", ACME)).toBeNull();
    expect(normalizeSlot("employer", "Acme", ACME)).toEqual({ dimension: "employer", value: "Acme" });
  });

  it("with the setting on takes the typed slots, aliases, scopes and compound names", () => {
    on();
    expect(normalizeSlot("team", "Platform", ACME)).toEqual({ dimension: "team", value: "Platform" });
    expect(normalizeSlot("hq", "Lisbon", ACME)).toEqual({ dimension: "location", value: "Lisbon" });
    expect(normalizeSlot("lead", "Bob", ACME, "operations")).toEqual({ dimension: "lead:ops", value: "Bob" });
    expect(normalizeSlot("lead:Operations", "Bob", ACME)).toEqual({ dimension: "lead:ops", value: "Bob" });
    expect(normalizeSlot("ops_lead", "Bob", ACME)).toEqual({ dimension: "lead:ops", value: "Bob" });
    expect(normalizeSlot("cloud_vendor", "Example Cloud", ACME)).toEqual({ dimension: "vendor:cloud", value: "Example Cloud" });
    expect(normalizeSlot("vendor", "Example Cloud", ACME, "primary")).toEqual({ dimension: "vendor", value: "Example Cloud" });
    expect(normalizeSlot("lead", "Bob", ACME, "ops!")).toBeNull();
    expect(normalizeSlot("team:x", "Platform", ACME)).toBeNull();
    expect(normalizeSlot("pricing", "$10", ACME)).toBeNull();
  });
});

describe("change cue (N29)", () => {
  const row = (id: number, value: string, from: string, page: string, fact: string): SlotRow => ({
    id, source_id: "default", entity_slug: ACME, dimension: "location", value_hash: value, valid_from: from, source_markdown_slug: page, fact, value,
  });
  const rows = [row(1, "lisbon", "2024-01-01", "notes/a", "Acme is based in Lisbon"),
    row(2, "porto", "2025-01-01", "notes/b", "Correction: Acme is headquartered in Porto")];

  it("a correction across pages ends the earlier value only with the setting on", () => {
    expect(deriveSlotEnds(rows).size).toBe(0);
    on();
    expect(deriveSlotEnds(rows).get(1)?.by).toBe(2);
  });

  it("the typed cue reads a bounded slice and stays fast on hostile text", () => {
    const hostile = `correction${" ".repeat(CUE_TEXT_CHARS * 4)}x`;
    const t0 = performance.now();
    TYPED_CHANGE_CUE.test(hostile.slice(0, CUE_TEXT_CHARS));
    deriveSlotEnds([rows[0]!, { ...rows[1]!, fact: hostile }], TYPED_CHANGE_CUE);
    slotHistoryDimensions(`who ${" ".repeat(4000)} led`);
    classifyFactType(`started ${" ".repeat(4000)}`);
    claimsDiverge(`a ${"(".repeat(3000)}`, `b ${")".repeat(3000)}`);
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});

describe("slot history (N28)", () => {
  it("lists every value oldest first with when a later one ended it", () => {
    on();
    const row = (id: number, value: string, from: string, fact: string): SlotRow => ({
      id, source_id: "default", entity_slug: ACME, dimension: "lead:ops", value_hash: value, valid_from: from, source_markdown_slug: "notes/a", fact, value,
    });
    const rows = [row(1, "Ana", "2023-01-01", "Ana leads ops"), row(2, "Ana", "2023-06-01", "Ana still leads ops"),
      row(3, "Bob", "2024-02-01", "Bob took over ops"), row(4, "Cleo", "2025-03-01", "Cleo took over ops")];
    expect(buildSlotHistory(rows, deriveSlotEnds(rows))).toEqual([{
      source_id: "default", entity_slug: ACME, dimension: "lead:ops", stints: [
        { value: "Ana", from: "2023-01-01", until: "2024-02-01", ended_by: 3, fact_ids: [1, 2] },
        { value: "Bob", from: "2024-02-01", until: "2025-03-01", ended_by: 4, fact_ids: [3] },
        { value: "Cleo", from: "2025-03-01", until: null, ended_by: null, fact_ids: [4] },
      ],
    }]);
    expect(buildSlotHistory([rows[0]!], new Map())).toEqual([]);
  });

  it("knows a history question from a current-value one", () => {
    expect(slotHistoryDimensions("Who led the ops team before Cleo?")).toContain("lead");
    expect(slotHistoryDimensions("Which employers has Alice had?")).toEqual(["employer"]);
    expect(slotHistoryDimensions("Who leads ops now?")).toEqual([]);
    expect(slotHistoryDimensions("What does Alice like?")).toEqual([]);
  });
});

describe("dedup veto (N32)", () => {
  it("keeps facts apart that differ in a name, version or path, whatever the setting", () => {
    const pairs: Array<[string, string]> = [
      ["Alice met Bob in Lisbon", "Alice met Carol in Lisbon"],
      ["The service reads config from src/core/a.ts", "The service reads config from src/core/b.ts"],
      ["Deploys need node v20.1", "Deploys need node v22.4"],
      ["Reports to Ana Lee since the reorg", "Reports to Bob Ray since the reorg"],
      ["Uses Postgres", "Uses SQLite"],
    ];
    const same: Array<[string, string]> = [
      ["Alice met Bob in Lisbon", "Alice met Bob in Lisbon."],
      ["Alice likes green tea", "alice really likes green tea"],
      ["Alice moved to Lisbon", "ALICE MOVED TO LISBON"],
    ];
    for (const set of [off, on]) {
      set();
      for (const [a, b] of pairs) expect(claimsDiverge(a, b)).toBe(true);
      for (const [a, b] of same) expect(claimsDiverge(a, b)).toBe(false);
    }
  });
});

describe("slot tagging call", () => {
  const fn = (reply: string, seen: string[]): SonnetFn => async (req) => {
    seen.push(req.system);
    return { text: reply, usage: { inputTokens: 1, outputTokens: 1 }, modelId: "m", stopReason: "end_turn" } as Awaited<ReturnType<SonnetFn>>;
  };
  const reply = JSON.stringify({ slots: [{ i: 1, dimension: "lead", value: "Bob", scope: "operations" }] });
  const candidate = [{ fact: "Bob now runs operations at Acme", person: "Acme Example", type: "company", entity_slug: ACME }];

  it("asks the old prompt and keeps no typed slot with the setting off", async () => {
    const seen: string[] = [];
    expect((await tagSlots(fn(reply, seen), candidate)).slots).toEqual([null]);
    expect(seen).toEqual([SLOT_TAG_SYSTEM]);
  });

  it("asks the typed prompt and keeps the scoped slot with the setting on", async () => {
    on();
    const seen: string[] = [];
    expect((await tagSlots(fn(reply, seen), candidate)).slots).toEqual([{ dimension: "lead:ops", value: "Bob" }]);
    expect(seen).toEqual([FACT_TYPE_SLOT_TAG_SYSTEM]);
  });
});

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`typed facts ${engine.name}`, () => {
  let db: Awaited<ReturnType<typeof engine.open>>;
  beforeAll(async () => {
    db = await engine.open();
    await putPage(db.storage, { slug: ACME, type: "company", title: "Acme Example" });
    await putPage(db.storage, { slug: "people/ora-lee", type: "person", title: "Ora Lee" });
    on();
    await addFact(db.storage, { entity_slug: ACME, fact: "Ana leads operations at Acme Example", valid_from: "2023-01-01", source_slug: "notes/a", slot: { dimension: "lead:ops", value: "Ana" } });
    await addFact(db.storage, { entity_slug: ACME, fact: "Ana still runs operations at Acme Example", valid_from: "2023-06-01", source_slug: "notes/a2", slot: { dimension: "lead:ops", value: "Ana" } });
    await addFact(db.storage, { entity_slug: ACME, fact: "Ana is the operations lead at Acme Example", valid_from: "2023-09-01", source_slug: "notes/a3", slot: { dimension: "lead:ops", value: "Ana" } });
    await addFact(db.storage, { entity_slug: ACME, fact: "Bob took over operations at Acme Example", valid_from: "2024-02-01", source_slug: "notes/b", slot: { dimension: "lead:ops", value: "Bob" } });
    await addFact(db.storage, { entity_slug: ACME, fact: "Acme Example switched its cloud vendor to Example Cloud", valid_from: "2024-03-01", source_slug: "notes/c", kind: "fact" });
    await addFact(db.storage, { entity_slug: "people/ora-lee", fact: "She prefers window seats", valid_from: "2024-01-01", source_slug: "notes/d" });
    off();
    await addFact(db.storage, { entity_slug: ACME, fact: "Acme Example is based in Lisbon", valid_from: "2023-05-01", source_slug: "notes/f", slot: { dimension: "location", value: "Lisbon" } });
    await addFact(db.storage, { entity_slug: ACME, fact: "Correction: Acme Example is headquartered in Porto", valid_from: "2024-05-01", source_slug: "notes/g", slot: { dimension: "location", value: "Porto" } });
  });
  afterAll(async () => { await db.close(); });

  it("stores no typed slot with the setting off", async () => {
    const f = await addFact(db.storage, { entity_slug: ACME, fact: "Acme Example is in the Beta stage", source_slug: "notes/e", slot: { dimension: "status", value: "Beta" } });
    const r = await db.storage.engine().query<{ slot_dimension: string | null }>("SELECT slot_dimension FROM entity_facts WHERE id = $1", [f.id]);
    expect(r.rows[0]!.slot_dimension).toBeNull();
  });

  it("migration 229 accepts typed slots and refuses a malformed scope", async () => {
    const e = db.storage.engine();
    await expect(e.query(`UPDATE entity_facts SET slot_dimension = 'vendor:cloud' WHERE fact LIKE '%cloud vendor%'`)).resolves.toBeDefined();
    await expect(e.query(`UPDATE entity_facts SET slot_dimension = 'lead:Ops' WHERE fact LIKE '%cloud vendor%'`)).rejects.toThrow();
    await expect(e.query(`UPDATE entity_facts SET slot_dimension = 'hobby' WHERE fact LIKE '%cloud vendor%'`)).rejects.toThrow();
    await e.query(`UPDATE entity_facts SET slot_dimension = NULL WHERE fact LIKE '%cloud vendor%'`);
  });

  it("entity_facts and entity_recall carry the slot history only with the setting on", async () => {
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse((await dispatchTool(db.storage, { name, arguments: args }, {})).content[0]!.text);
    expect((await call("entity_facts", { entity_slug: ACME })).slot_history).toBeUndefined();
    on();
    const history = (await call("entity_facts", { entity_slug: ACME })).slot_history;
    expect(history.map((h: { dimension: string }) => h.dimension)).toEqual(["lead:ops", "location"]);
    expect(history[0].stints.map((s: { value: string; until: string | null }) => [s.value, s.until])).toEqual([["Ana", "2024-02-01"], ["Bob", null]]);
    expect((await call("entity_recall", { slug: ACME })).slot_history).toEqual(history);
    // Narrowed to one page, the request gets no history of facts outside it.
    expect((await call("entity_facts", { entity_slug: ACME, source_slug: "notes/b" })).slot_history).toBeUndefined();
    // Facts since a date keep the history from the value current then.
    const since = (await call("entity_facts", { entity_slug: ACME, since: "2024-03-01" })).slot_history;
    expect(since?.find((h: { dimension: string }) => h.dimension === "lead:ops")).toBeUndefined();
    expect(await listFacts(db.storage, ACME, { decay: false })).not.toContainEqual(expect.objectContaining({ fact: "Ana leads operations at Acme Example" }));
  });

  it("the query facts block keeps the ended value for a history question, oldest first", async () => {
    const q = "Who led operations at Acme Example before Bob took over?";
    expect((await matchQueryFacts(db.storage.engine(), q)).map(f => f.fact)).not.toContain("Ana leads operations at Acme Example");
    on();
    const facts = await matchQueryFacts(db.storage.engine(), q);
    expect(facts[0]).toMatchObject({ fact: "Ana leads operations at Acme Example", valid_until: "2024-02-01" });
    expect(facts.map(f => f.fact)).toContain("Bob took over operations at Acme Example");
    // A restated value takes one place, not three.
    expect(facts.filter(f => f.fact.startsWith("Ana"))).toHaveLength(1);
  });

  it("asked for meetings only, the history leaves out values no meeting stated", async () => {
    on();
    await putPage(db.storage, { slug: "notes/b", type: "meeting", title: "Hand-over" });
    try {
      const facts = await matchQueryFacts(db.storage.engine(), "Who led operations at Acme Example before Bob took over?", undefined, false, {}, "meeting");
      expect(facts.map(f => f.fact)).toEqual(["Bob took over operations at Acme Example"]);
    } finally { await db.storage.engine().query("DELETE FROM pages WHERE slug = 'notes/b'"); }
  });

  it("a history question whose only match is the old value still gets the whole history", async () => {
    on();
    const facts = await matchQueryFacts(db.storage.engine(), "Did Ana previously lead operations at Acme Example?");
    expect(facts.map(f => [f.fact.split(" ")[0], f.valid_until ?? null])).toEqual([["Ana", "2024-02-01"], ["Bob", null]]);
  });

  it("the query facts block finds a fact by the first word of its key only with the setting on", async () => {
    const ids = async () => (await matchQueryFacts(db.storage.engine(), "ora window seats")).map(f => f.fact);
    expect(await ids()).not.toContain("She prefers window seats");
    on();
    expect(await ids()).toContain("She prefers window seats");
  });

  it("the preview counts typed facts and history links and writes nothing", async () => {
    const before = (await db.storage.engine().query<{ n: number; h: string }>(
      "SELECT count(*)::int AS n, md5(string_agg(id::text || COALESCE(slot_dimension, '') || fact, ',' ORDER BY id)) AS h FROM entity_facts")).rows[0];
    const p = await previewFactTypes(db.storage.engine());
    expect(p.enabled).toBe(false);
    expect(p.types.lead).toEqual({ stored: 4, cue: 0 });
    expect(p.types.vendor!.cue).toBe(1);
    expect(p.types.location).toEqual({ stored: 2, cue: 0 });
    expect(p.history).toMatchObject({ slot_facts: 6, ended_now: 3, ended_typed: 4, newly_linked: 1, unlinked: 0, histories_now: 1, histories_typed: 2 });
    expect(p.entities[0]).toMatchObject({ entity_slug: ACME, page_type: "company" });
    expect(p.sample.length).toBeGreaterThan(0);
    expect(p.sample.length).toBeLessThanOrEqual(20);
    const after = (await db.storage.engine().query<{ n: number; h: string }>(
      "SELECT count(*)::int AS n, md5(string_agg(id::text || COALESCE(slot_dimension, '') || fact, ',' ORDER BY id)) AS h FROM entity_facts")).rows[0];
    expect(after).toEqual(before);
  });

  it("a long question costs the facts block about what a short one does", async () => {
    const engine = db.storage.engine();
    const words = Array.from({ length: 32 }, (_, i) => `term${String.fromCharCode(97 + (i % 26))}${i}`);
    await engine.query(
      `INSERT INTO entity_facts (entity_slug, fact, confidence) SELECT 'notes/long', $1 || ' row ' || g, 1 FROM generate_series(1, 1000) g`,
      [words.join(" ")]);
    const fastest = async (q: string) => {
      let best = Infinity;
      for (let i = 0; i < 3; i++) {
        const at = performance.now();
        expect((await matchQueryFacts(engine, q)).length).toBeGreaterThan(0);
        best = Math.min(best, performance.now() - at);
      }
      return best;
    };
    // Ten times and more while each row's terms were built again for every word.
    expect(await fastest(words.join(" ")) / await fastest(words.slice(0, 2).join(" "))).toBeLessThan(5);
    await engine.query("DELETE FROM entity_facts WHERE entity_slug = 'notes/long'");
  });

  it("facts types --preview runs on the caller's storage without migrating or closing it", async () => {
    const log = console.log;
    let out = "";
    console.log = (line: string) => { out += line; };
    try {
      expect(await runFacts({ sub: "types", preview: true, json: true, storage: db.storage })).toBe(0);
      expect(await runFacts({ sub: "types", json: true, storage: db.storage })).toBe(2);
    } finally {
      console.log = log;
    }
    expect(JSON.parse(out)).toMatchObject({ ok: true, preview: true, enabled: false });
    expect((await db.storage.engine().query<{ n: number }>("SELECT count(*)::int AS n FROM entity_facts")).rows[0]!.n).toBeGreaterThan(0);
  });
});
