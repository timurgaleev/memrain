/**
 * Statements that disagree, decided by their dates (core/conflict-settle.ts), and the ones that are no disagreement.
 * Value: protects=a right fact is never ended by a guess, and a decision the night made can be taken back;
 * fails_when=two figures of one page and day are asked about, a fact ends without a later date, a stated change or
 * enough trust, a hidden fact ends a visible one, or Undo leaves the older one ended; why_new=every pair waited for a
 * person; seam=none, the night phases and the learned tool are run as they are
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { runCycleOnce } from "../src/core/cycle/index.ts";
import { conflictsToReview } from "../src/core/conflict-review.ts";
import { forgetFact } from "../src/core/facts-recall.ts";
import { mergeOntologyFact } from "../src/core/ontology-facts.ts";
import { contestedWith } from "../src/core/typed-conflicts.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";

setDefaultTimeout(120_000);

for (const spec of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`conflicts decided by date (${spec.name})`, () => {
  let db: Awaited<ReturnType<typeof spec.open>>;
  const engine = () => db.storage.engine();
  beforeAll(async () => { db = await spec.open(); });
  afterAll(() => db.close());
  beforeEach(() => engine().exec("TRUNCATE entity_facts CASCADE; DELETE FROM synth_contradictions; DELETE FROM learned_items;"));

  const insert = async (fields: Record<string, unknown>) => {
    const row = { entity_slug: "companies/acme", source_id: "default", visibility: "private", ...fields };
    const keys = Object.keys(row);
    return Number((await engine().query<{ id: string }>(
      `INSERT INTO entity_facts (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id::text`, Object.values(row))).rows[0]!.id);
  };
  const figure = (value: string, from: string, fact: string, more: Record<string, unknown> = {}) =>
    insert({ fact, claim_metric: "price", claim_value: value, claim_unit: "EUR", claim_period: "monthly", valid_from: from, ...more });
  const judged = (a: number, b: number, kind: string) => engine().query(
    `INSERT INTO synth_contradictions (pair_key, a_ref, a_kind, a_text, b_ref, b_kind, b_text, severity, axis, confidence, resolution_kind, source_id, prompt_version, model_id)
     VALUES ($1, $2, 'fact', 'a', $3, 'fact', 'b', 'medium', 'value', 0.9, $4, 'default', 'v9', 'test')`, [`v9:${a}:${b}`, String(a), String(b), kind]);
  const night = async () => (await runCycleOnce(engine(), { phases: ["claim-conflicts", "learned-note"] })).phases[0]!.detail as { found: number; settled: number };
  const asked = async () => (await conflictsToReview(engine(), { held: { except: [] }, owner: true }, { limit: 50 })).map((c) => [c.a.ref, c.b.ref].map(Number));
  const until = async (id: number) => (await engine().query<{ u: string | null }>(`SELECT valid_until::text AS u FROM entity_facts WHERE id = $1`, [id])).rows[0]!.u;
  const learned = async (args: Record<string, unknown>) => JSON.parse((await dispatchTool(db.storage, { name: "learned", arguments: args })).content[0]!.text) as { items: any[]; results: any[] };
  const settled = async () => (await learned({ kinds: ["conflict_settled"] })).items;

  it("does not take two figures of one page and day for a disagreement", async () => {
    const page = { source_slug: "notes/offers" };
    const first = await figure("100", "2026-11-01", "Offer A costs 100", page);
    await figure("120", "2026-11-01", "Offer B costs 120", page);
    expect(await night()).toEqual({ found: 0, settled: 0 });
    expect(await asked()).toEqual([]);
    expect((await contestedWith(engine(), [first])).size).toBe(0);
    // Two days of one page are two statements.
    await figure("130", "2026-11-05", "The offer costs 130", page);
    expect((await night()).found).toBe(1);
  });

  it("ends the older figure where a later one says that it changed, and says so", async () => {
    const older = await figure("100", "2026-11-01", "Hosting costs 100", { source_slug: "notes/a" });
    const newer = await figure("120", "2026-11-15", "Hosting was raised to 120", { source_slug: "notes/b" });
    expect(await night()).toEqual({ found: 1, settled: 1 });
    expect(await asked()).toEqual([]);
    expect([await until(older), await until(newer)]).toEqual(["2026-11-15", null]);
    expect(await settled()).toMatchObject([{ kind: "conflict_settled", subject: "companies/acme", target: { older: "Hosting costs 100", newer: "Hosting was raised to 120", from: "2026-11-15" } }]);
  });

  it("Undo brings the older one back, and the pair is not decided or asked about again", async () => {
    const older = await figure("100", "2026-11-01", "Hosting costs 100");
    await figure("120", "2026-11-15", "Hosting was raised to 120");
    await night();
    const [item] = await settled();
    expect((await learned({ action: "undo", ids: [item.id], dry_run: true })).results).toMatchObject([{ outcome: "would_undo" }]);
    expect(await until(older)).toBe("2026-11-15");
    expect((await learned({ action: "undo", ids: [item.id] })).results).toMatchObject([{ outcome: "undone" }]);
    expect(await until(older)).toBeNull();
    expect(await night()).toEqual({ found: 0, settled: 0 });
    expect([await asked(), await settled()]).toEqual([[], []]);
  });

  for (const [why, older, newer] of [
    ["no change is stated", {}, { fact: "Hosting costs 120" }],
    ["the change is of something else", {}, { fact: "Hosting costs 120; we raised the number of seats to five" }],
    ["the change is of something else, given as the reason", {}, { fact: "Hosting costs 120 because we raised seats to 30" }],
    ["the reason of the change comes first", {}, { fact: "Since we raised the seats hosting costs 120" }],
    ["the change is of something else in one sentence", {}, { fact: "Support was upgraded and hosting costs 120" }],
    ["both are of one day", {}, { valid_from: "2026-11-01" }],
    ["the newer one is less trusted", { written_by_principal: "operator" }, { written_by_principal: "connector:mail" }],
    ["the newer one is private", { visibility: "world" }, { visibility: "private" }],
    ["the older one has an end of its own", { valid_until: "2027-06-01" }, {}],
    ["the older one is a row of a page", { source_markdown_slug: "notes/a", row_num: 1 }, {}],
  ] as Array<[string, Record<string, unknown>, Record<string, unknown>]>) it(`asks when ${why}`, async () => {
    const a = await figure("100", "2026-11-01", "Hosting costs 100", older);
    const end = await until(a);
    const b = await figure("120", "2026-11-15", "Hosting was raised to 120", newer);
    expect(await night()).toEqual({ found: 1, settled: 0 });
    expect(await asked()).toEqual([[a, b]]);
    expect(await until(a)).toBe(end);
  });

  for (const fact of ["The price went up in May, hosting was raised from 100 to 120 EUR", "Hosting now costs €120.00, as agreed"]) {
    it(`decides on "${fact}"`, async () => {
      await figure("100", "2026-11-01", "Hosting costs 100");
      await figure("120", "2026-11-15", fact);
      expect(await night()).toEqual({ found: 1, settled: 1 });
    });
  }

  it("reaches a clear pair behind more unclear ones than one read takes", async () => {
    await engine().query(`WITH f AS (INSERT INTO entity_facts (entity_slug, source_id, visibility, fact, valid_from)
        SELECT 'companies/many-' || (i / 2), 'default', 'private', 'note ' || i, DATE '2026-01-01' + i % 2 FROM generate_series(0, 4003) i RETURNING id, entity_slug)
      INSERT INTO synth_contradictions (pair_key, a_ref, a_kind, a_text, b_ref, b_kind, b_text, resolution_kind, source_id, prompt_version, model_id)
      SELECT entity_slug, min(id)::text, 'fact', 'a', max(id)::text, 'fact', 'b', 'both', 'default', 'v9', 'test' FROM f GROUP BY entity_slug`);
    await judged(await insert({ fact: "The launch is in May", valid_from: "2026-10-01" }), await insert({ fact: "The launch is in June", valid_from: "2026-10-09" }), "supersede");
    expect((await night()).settled).toBe(1);
  });

  it("of a pair the comparison found, decides only when it called one side outdated", async () => {
    const pair = async (kind: string) => {
      const a = await insert({ fact: "The launch is in May", valid_from: "2026-10-01" });
      const b = await insert({ fact: "The launch is in June", valid_from: "2026-11-01" });
      await judged(b, a, kind);
      return a;
    };
    const outdated = await pair("supersede");
    const open = await pair("synthesize");
    expect((await night()).settled).toBe(1);
    expect([await until(outdated), await until(open)]).toEqual(["2026-11-01", null]);
  });

  it("a role told later with an older date is history, and both stand when they begin on one day", async () => {
    const role = (value: string, source_slug: string, validFrom: string) =>
      mergeOntologyFact(db.storage, { sourceId: "default", entitySlug: "people/ann", dimension: "role", value, source_slug, validFrom });
    const now = (await role("director", "meetings/b", "2026-11-01")).factId!;
    const before = (await role("engineer", "meetings/a", "2026-02-01")).factId!;
    expect((await night()).settled).toBe(1);
    expect([await until(before), await until(now), await asked()]).toEqual(["2026-11-01", null, []]);
    const same = (await role("investor", "meetings/c", "2026-11-01")).factId!;
    expect((await night()).settled).toBe(0);
    expect(await asked()).toEqual([[now, same]]);
  });

  it("takes the decision back when the fact it went by was wrong, and keeps it when that one was corrected", async () => {
    const older = await figure("100", "2026-11-01", "Hosting costs 100");
    const wrong = await figure("120", "2026-11-15", "Hosting was raised to 120");
    await night();
    await engine().query(`UPDATE entity_facts SET forgotten_at = now(), forgotten_cause = 'supersede' WHERE id = $1`, [wrong]);
    await night();
    expect(await until(older)).toBe("2026-11-15");
    await engine().query(`UPDATE entity_facts SET forgotten_at = NULL, forgotten_cause = NULL WHERE id = $1`, [wrong]);
    await forgetFact(db.storage, wrong, { reason: "wrong" });
    await night();
    expect(await until(older)).toBeNull();
    expect(await settled()).toEqual([]);
  });
});
