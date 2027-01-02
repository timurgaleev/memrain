/**
 * Statements that disagree, found by arithmetic and answered by a person (core/typed-conflicts.ts, core/conflict-review.ts).
 * Value: protects=one entry for two figures of one month, kept answered, and never one from a source the reader does not
 * hold; fails_when=the night writes the pair twice, writes one entry per pair of a figure said many times, asks again
 * after "both are right", or lists a pair of another person; why_new=the figures were only compared when somebody asked;
 * seam=none, the night phase and the list are run as they are
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { runCycleOnce } from "../src/core/cycle/index.ts";
import { conflictsToReview, countConflicts, markBothRight, type ConflictReader } from "../src/core/conflict-review.ts";
import { forgetFact } from "../src/core/facts-recall.ts";
import { registerSource } from "../src/core/sources.ts";

setDefaultTimeout(120_000);

for (const spec of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`statements that disagree (${spec.name})`, () => {
  let db: Awaited<ReturnType<typeof spec.open>>;
  const engine = () => db.storage.engine();
  beforeAll(async () => {
    db = await spec.open();
    await registerSource(engine(), { id: "person-bob", kind: "vault", pathPrefix: "/person-bob" });
  });
  afterAll(() => db.close());
  beforeEach(() => engine().exec("TRUNCATE entity_facts CASCADE; DELETE FROM synth_contradictions; DELETE FROM learned_items;"));

  const claim = async (value: string, source = "default", entity = "companies/acme") => Number((await engine().query<{ id: string }>(
    `INSERT INTO entity_facts (entity_slug, fact, claim_metric, claim_value, claim_unit, claim_period, valid_from, source_id, visibility)
     VALUES ($1, $2, 'Revenue', $3::numeric, 'EUR', 'monthly', '2026-11-01', $4, 'private') RETURNING id::text`,
    [entity, `${entity} made ${value} in November`, value, source])).rows[0]!.id);
  const night = async () => (await runCycleOnce(engine(), { phases: ["claim-conflicts"] })).phases.map((p) => [p.status, { found: (p.detail as { found: number }).found }]);
  const OWNER = { held: { except: ["person-bob"] }, owner: true };
  const BOB = { held: { only: ["person-bob"] }, owner: false };
  const list = async (who: ConflictReader = OWNER) => (await conflictsToReview(engine(), who, { limit: 50 })).map((c) => [c.a.ref, c.b.ref].map(Number));

  it("gives two figures for one month one entry, however often the night runs", async () => {
    const [first, second] = [await claim("100"), await claim("120")];
    expect(await night()).toEqual([["ok", { found: 1 }]]);
    expect(await night()).toEqual([["ok", { found: 0 }]]);
    expect(await list()).toEqual([[first, second]]);
    expect(await countConflicts(engine(), OWNER)).toBe(1);
    const [entry] = await conflictsToReview(engine(), OWNER, { limit: 50 });
    expect(entry).toMatchObject({ source_id: "default", axis: "value", a: { kind: "fact", text: "companies/acme made 100 in November", about: "companies/acme" } });
  });

  it("asks about one figure once at a time, and about the rest when a side is withdrawn", async () => {
    const ids = [await claim("100"), await claim("110"), await claim("120"), await claim("130")];
    await night();
    await night();
    expect(await list()).toEqual([[ids[2]!, ids[3]!]]);
    await forgetFact(db.storage, ids[3]!, { reason: "wrong" });
    expect(await list()).toEqual([]);
    await night();
    expect(await list()).toEqual([[ids[1]!, ids[2]!]]);
  });

  it("does not ask again once both were called right, also after the pointer of the note is gone", async () => {
    await claim("100");
    await claim("120");
    await night();
    const [entry] = await conflictsToReview(engine(), OWNER, { limit: 50 });
    expect(await markBothRight(engine(), OWNER, entry!.id)).toBe(true);
    expect(await markBothRight(engine(), OWNER, entry!.id)).toBe(false);
    await runCycleOnce(engine(), { phases: ["claim-conflicts", "learned-note"] });
    expect(await list()).toEqual([]);
    expect((await engine().query(`SELECT 1 FROM learned_items li WHERE li.kind = 'conflict_found' AND li.state = 'pending'`)).rows).toEqual([]);
  });

  it("never pairs two sources, and shows or answers a pair only for who holds its source", async () => {
    await claim("100");
    const [a, b] = [await claim("120", "person-bob"), await claim("130", "person-bob")];
    await night();
    expect(await list()).toEqual([]);
    expect(await list(BOB)).toEqual([[a, b]]);
    const [entry] = await conflictsToReview(engine(), BOB, { limit: 50 });
    expect(await markBothRight(engine(), OWNER, entry!.id)).toBe(false);
    expect(await countConflicts(engine(), BOB)).toBe(1);
  });

  it("compares a large set of figures in one pass", async () => {
    await engine().query(`INSERT INTO entity_facts (entity_slug, fact, claim_metric, claim_value, claim_unit, claim_period, valid_from, source_id)
      SELECT 'companies/c' || (g / 2), 'c' || (g / 2) || ' made ' || g, 'revenue', g, 'EUR', 'monthly', '2026-11-01', 'default' FROM generate_series(0, 9999) g`);
    const started = Date.now();
    expect(await night()).toEqual([["ok", { found: 500 }]]);
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it("looks at the newest statements of a figure said thousands of times, and still asks when one value was repeated", async () => {
    const said = (entity: string, from: number, to: number, value: string) => engine().query(`INSERT INTO entity_facts (entity_slug, fact, claim_metric, claim_value, claim_unit, claim_period, valid_from, source_id)
      SELECT '${entity}', 'said ' || g, 'revenue', ${value}, 'EUR', 'monthly', '2026-11-01', 'default' FROM generate_series(${from}, ${to}) g`);
    await said("companies/many", 1, 6000, "g");
    await said("companies/twice", 1, 1, "7");
    await said("companies/twice", 2, 400, "8");
    const started = Date.now();
    expect(await night()).toEqual([["ok", { found: 2 }]]);
    expect(Date.now() - started).toBeLessThan(3_000);
    const shown = await conflictsToReview(engine(), OWNER, { limit: 50 });
    expect(shown.map((c) => [c.a.text, c.b.text])).toEqual(expect.arrayContaining([["said 5999", "said 6000"], ["said 1", "said 400"]]));
  });

  it("finds the one other value behind many statements of the same", async () => {
    await claim("20");
    await engine().query(`INSERT INTO entity_facts (entity_slug, fact, claim_metric, claim_value, claim_unit, claim_period, valid_from, valid_until, source_id)
      SELECT 'companies/acme', 'ten until ' || g, 'revenue', 10, 'EUR', 'monthly', '2026-11-01', DATE '2026-12-01' + g, 'default' FROM generate_series(1, 60) g`);
    // An older pair that overlaps, behind newer statements that overlap nothing.
    await engine().query(`INSERT INTO entity_facts (entity_slug, fact, claim_metric, claim_value, claim_unit, claim_period, valid_from, valid_until, source_id)
      SELECT 'companies/gap', f, 'revenue', v, 'EUR', 'monthly', a::date, b::date, 'default'
        FROM (VALUES ('old 1', 1, '2026-11-20', '2027-01-01'), ('old 2', 2, '2026-11-25', NULL)) AS x(f, v, a, b)`);
    await engine().query(`INSERT INTO entity_facts (entity_slug, fact, claim_metric, claim_value, claim_unit, claim_period, valid_from, valid_until, source_id)
      SELECT 'companies/gap', 'short ' || g, 'revenue', 3, 'EUR', 'monthly', '2026-11-01', DATE '2026-11-01' + 1 + g % 10, 'default' FROM generate_series(1, 60) g`);
    expect(await night()).toEqual([["ok", { found: 2 }]]);
    const shown = (await conflictsToReview(engine(), OWNER, { limit: 50 })).map((c) => [c.a.text, c.b.text]);
    expect(shown).toContainEqual(["old 1", "old 2"]);
    expect(shown.flat()).toContain("companies/acme made 20 in November");
  });
});
