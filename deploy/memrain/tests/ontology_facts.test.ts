/**
 * Per-entity dimensional ontology (rides entity_facts, migration 097). Covers
 * the merge cases (insert / noop / corroborate / forward-supersede / backdated
 * history / novel-dimension quarantine), asof valid-time travel, tenant
 * isolation, and the conflict detector.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import {
  mergeOntologyFact,
  getOntology,
  discoverOntologyDimensions,
  findOntologyConflicts,
  countOntologyConflicts,
} from "../src/core/ontology-facts.ts";
import { conflictsToReview } from "../src/core/conflict-review.ts";
import { decideTrustProposal } from "../src/core/trust-proposals.ts";
import { valueHash } from "../src/core/chronicle/ontology.ts";
import type { OntologyObservationInput } from "../src/core/chronicle/types.ts";

let tmp: string;
let storage: Storage;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-onto-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(async () => {
  await storage.engine().query("DELETE FROM synth_contradictions");
  await storage.engine().query("DELETE FROM entity_facts");
});

const ENTITY = "people/alice";
const SCOPE = { sourceIds: ["default"] };

/** entity_facts.source_id FKs to sources — provision a tenant before use. */
async function ensureSource(id: string): Promise<void> {
  await storage.engine().query(
    `INSERT INTO sources (id, kind, path_prefix) VALUES ($1, 'other', $2)
     ON CONFLICT DO NOTHING`,
    [id, `tenant:${id}`],
  );
}

function merge(obs: Partial<OntologyObservationInput> & { value: string; source_slug: string }) {
  return mergeOntologyFact(storage, {
    entitySlug: ENTITY,
    dimension: "role",
    sourceId: "default",
    ...obs,
  });
}

describe("mergeOntologyFact", () => {
  it("inserts a first observation", async () => {
    const r = await merge({ value: "advisor", source_slug: "meetings/a", validFrom: "2026-06-01" });
    expect(r.action).toBe("inserted");
    expect(r.factId).not.toBeNull();
  });

  it("is a noop on an identical re-write from the same source", async () => {
    await merge({ value: "advisor", source_slug: "meetings/a", validFrom: "2026-06-01" });
    const r = await merge({ value: "advisor", source_slug: "meetings/a", validFrom: "2026-06-01" });
    expect(r.action).toBe("noop");
  });

  it("corroborates + bumps confidence from a different source", async () => {
    const first = await merge({ value: "advisor", source_slug: "meetings/a", validFrom: "2026-06-01" });
    const r = await merge({ value: "advisor", source_slug: "meetings/b", validFrom: "2026-06-02" });
    expect(r.action).toBe("corroborated");
    const cur = await storage.engine().query<{ confidence: number }>(
      "SELECT confidence FROM entity_facts WHERE id = $1",
      [first.factId],
    );
    expect(Number(cur.rows[0]!.confidence)).toBeGreaterThan(0.7);
    // The corroboration row itself is retired + linked to the surviving claim.
    const corr = await storage.engine().query<{ forgotten_cause: string; consolidated_into: number }>(
      "SELECT forgotten_cause, consolidated_into FROM entity_facts WHERE id = $1",
      [r.factId],
    );
    expect(corr.rows[0]!.forgotten_cause).toBe("consolidate");
    expect(Number(corr.rows[0]!.consolidated_into)).toBe(Number(first.factId));
  });

  it("forward-supersedes on a newer different value", async () => {
    const first = await merge({ value: "advisor", source_slug: "meetings/a", validFrom: "2026-06-01" });
    const r = await merge({ value: "investor", source_slug: "meetings/c", validFrom: "2026-06-15" });
    expect(r.action).toBe("superseded_prior");
    expect(Number(r.supersededId)).toBe(Number(first.factId));
    const vals = await getOntology(storage, ENTITY, SCOPE);
    expect(vals.map((v) => v.value)).toEqual(["investor"]);
  });

  it("records a backdated value as history without rewriting current", async () => {
    await merge({ value: "advisor", source_slug: "meetings/a", validFrom: "2026-06-01" });
    await merge({ value: "investor", source_slug: "meetings/c", validFrom: "2026-06-15" });
    const r = await merge({ value: "founder", source_slug: "meetings/d", validFrom: "2026-05-01" });
    expect(r.action).toBe("inserted");
    expect(r.conflict).toBe(true);
    const vals = await getOntology(storage, ENTITY, SCOPE);
    expect(vals.map((v) => v.value)).toEqual(["investor"]);
  });

  it("quarantines a novel dimension and hides it unless includeQuarantined", async () => {
    const r = await mergeOntologyFact(storage, {
      entitySlug: ENTITY, dimension: "mood", value: "buoyant",
      source_slug: "meetings/a", sourceId: "default",
    });
    expect(r.action).toBe("inserted");
    const plain = await getOntology(storage, ENTITY, SCOPE);
    expect(plain.find((v) => v.dimension === "mood")).toBeUndefined();
    const withQ = await getOntology(storage, ENTITY, { ...SCOPE, includeQuarantined: true });
    expect(withQ.find((v) => v.dimension === "mood")?.status).toBe("quarantined");
  });

  it("reopens a value after supersession (A→B→A)", async () => {
    await merge({ value: "advisor", source_slug: "meetings/a", validFrom: "2026-06-01" });
    await merge({ value: "investor", source_slug: "meetings/a", validFrom: "2026-06-15" });
    const back = await merge({ value: "advisor", source_slug: "meetings/a", validFrom: "2026-07-01" });
    // The re-open supersedes B forward; the closed historical A no longer blocks it.
    expect(back.action).toBe("superseded_prior");
    const cur = await getOntology(storage, ENTITY, SCOPE);
    expect(cur.map((v) => v.value)).toEqual(["advisor"]);
    // Three rows of history: A (closed), B (closed), A (open).
    const n = await storage.engine().query<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM entity_facts WHERE entity_slug = $1 AND dimension = 'role'",
      [ENTITY],
    );
    expect(n.rows[0]!.n).toBe(3);
    const open = await storage.engine().query<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM entity_facts WHERE entity_slug = $1 AND dimension = 'role' AND valid_until IS NULL AND forgotten_at IS NULL",
      [ENTITY],
    );
    expect(open.rows[0]!.n).toBe(1);
  });

  it("time-travels with asof", async () => {
    await merge({ value: "advisor", source_slug: "meetings/a", validFrom: "2026-06-01" });
    await merge({ value: "investor", source_slug: "meetings/c", validFrom: "2026-06-15" });
    const past = await getOntology(storage, ENTITY, { ...SCOPE, asof: "2026-06-10" });
    expect(past.map((v) => v.value)).toEqual(["advisor"]);
    const now = await getOntology(storage, ENTITY, SCOPE);
    expect(now.map((v) => v.value)).toEqual(["investor"]);
  });

  it("isolates tenants — a scoped read never sees another source's rows", async () => {
    await ensureSource("tenant-b");
    await merge({ value: "advisor", source_slug: "meetings/a", validFrom: "2026-06-01" });
    await mergeOntologyFact(storage, {
      entitySlug: ENTITY, dimension: "role", value: "investor",
      source_slug: "meetings/z", sourceId: "tenant-b", validFrom: "2026-06-01",
    });
    const a = await getOntology(storage, ENTITY, { sourceIds: ["default"] });
    expect(a.map((v) => v.value)).toEqual(["advisor"]);
    const b = await getOntology(storage, ENTITY, { sourceIds: ["tenant-b"] });
    expect(b.map((v) => v.value)).toEqual(["investor"]);
  });
});

describe("discoverOntologyDimensions", () => {
  it("counts entities + observations per dimension in scope", async () => {
    await merge({ value: "advisor", source_slug: "meetings/a", validFrom: "2026-06-01" });
    await mergeOntologyFact(storage, {
      entitySlug: "people/bob", dimension: "role", value: "founder",
      source_slug: "meetings/b", sourceId: "default", validFrom: "2026-06-01",
    });
    const dims = await discoverOntologyDimensions(storage, { sourceIds: ["default"] });
    const role = dims.find((d) => d.dimension === "role");
    expect(role?.entities).toBe(2);
    expect(role?.observations).toBe(2);
  });

  it("omits a private-only dimension under worldOnly", async () => {
    const seed = (dimension: string, value: string, visibility: string) =>
      storage.engine().query(
        `INSERT INTO entity_facts
           (entity_slug, fact, kind, visibility, dimension, value, value_hash, confidence, source_slug, valid_from, source_id)
         VALUES ($1, $2, 'fact', $3, $4, $5, $6, 0.8, 'meetings/x', '2026-06-01'::date, 'default')`,
        [ENTITY, `${dimension}: ${value}`, visibility, dimension, value, valueHash(value)],
      );
    await seed("role", "advisor", "world");
    await seed("salary", "confidential", "private");

    const all = await discoverOntologyDimensions(storage, { sourceIds: ["default"] });
    expect(all.map((d) => d.dimension).sort()).toEqual(["role", "salary"]);
    const world = await discoverOntologyDimensions(storage, { sourceIds: ["default"], worldOnly: true });
    expect(world.map((d) => d.dimension)).toEqual(["role"]);
  });
});

describe("findOntologyConflicts", () => {
  // Rows as an older release or a merge of two pages left them; what normal writes leave is tested below.
  async function seedOpen(
    value: string,
    source: string,
    sourceId = "default",
    visibility = "private",
    dimension = "role",
  ) {
    await storage.engine().query(
      `INSERT INTO entity_facts
         (entity_slug, fact, kind, visibility, dimension, value, value_hash, confidence, source_slug, valid_from, source_id)
       VALUES ($1, $2, 'fact', $7, $8, $3, $4, 0.8, $5, '2026-06-01'::date, $6)`,
      [ENTITY, `${dimension}: ${value}`, value, valueHash(value), source, sourceId, visibility, dimension],
    );
  }

  it("hides a private value from a remote (worldOnly) conflict read", async () => {
    await seedOpen("advisor", "meetings/a", "default", "world");
    await seedOpen("investor", "meetings/b", "default", "private");
    // Operator sees the disagreement; a remote caller sees only the world value,
    // so it never reads the private one and no conflict is reported.
    expect((await findOntologyConflicts(storage, { sourceIds: ["default"] })).length).toBe(1);
    expect(
      (await findOntologyConflicts(storage, { sourceIds: ["default"], worldOnly: true })).length,
    ).toBe(0);
  });

  it("flags >=2 open values from >=2 sources", async () => {
    await seedOpen("advisor", "meetings/a");
    await seedOpen("investor", "meetings/b");
    const conflicts = await findOntologyConflicts(storage, { sourceIds: ["default"] });
    expect(conflicts.length).toBe(1);
    expect(conflicts[0]!.dimension).toBe("role");
    expect(conflicts[0]!.values.length).toBe(2);
  });

  it("ignores disagreement from a single source", async () => {
    await seedOpen("advisor", "meetings/a");
    await seedOpen("investor", "meetings/a");
    const conflicts = await findOntologyConflicts(storage, { sourceIds: ["default"] });
    expect(conflicts.length).toBe(0);
  });

  it("does not surface another tenant's rows", async () => {
    await ensureSource("tenant-b");
    await seedOpen("advisor", "meetings/a");
    await seedOpen("investor", "meetings/b", "tenant-b");
    const conflicts = await findOntologyConflicts(storage, { sourceIds: ["default"] });
    expect(conflicts.length).toBe(0);
  });
});

describe("conflicts made by ordinary writes", () => {
  const pairs = async () => (await storage.engine().query<{ a_text: string; b_text: string; waits: boolean }>(
    "SELECT a_text, b_text, reviewed_at IS NULL AS waits FROM synth_contradictions ORDER BY id")).rows;
  const openValues = async () => (await storage.engine().query<{ value: string }>(
    "SELECT value FROM entity_facts WHERE dimension = 'role' AND valid_until IS NULL AND forgotten_at IS NULL AND dim_status = 'active' ORDER BY id")).rows.map((r) => r.value);

  // Value: protects=the owner learns that two notes disagree; fails_when=an older-dated value is stored already ended;
  // why_new=the tool could never report a conflict two writes made; seam=none
  it("an older-dated value from another source stands beside the current one, and asks once", async () => {
    await merge({ value: "investor", source_slug: "meetings/c", validFrom: "2026-06-15" });
    const r = await merge({ value: "founder", source_slug: "meetings/d", validFrom: "2026-05-01" });
    expect(r.conflict).toBe(true);
    const found = await findOntologyConflicts(storage, SCOPE);
    expect(found.map((c) => [c.entity_slug, c.dimension, c.values.map((v) => v.value).sort()])).toEqual([[ENTITY, "role", ["founder", "investor"]]]);
    expect(await pairs()).toEqual([{ a_text: "role: founder", b_text: "role: investor", waits: true }]);
    // The same statement again is no second pair, and the current value stays the newer one.
    await merge({ value: "founder", source_slug: "meetings/d", validFrom: "2026-05-01" });
    expect((await pairs()).length).toBe(1);
    expect((await getOntology(storage, ENTITY, SCOPE)).map((v) => v.value)).toEqual(["investor"]);
  });

  it("a value written down without a source counts as a source of its own", async () => {
    await mergeOntologyFact(storage, { entitySlug: ENTITY, dimension: "role", value: "investor", sourceId: "default", validFrom: "2026-06-15" });
    await merge({ value: "founder", source_slug: "meetings/d", validFrom: "2026-05-01" });
    expect((await findOntologyConflicts(storage, SCOPE)).length).toBe(1);
  });

  it("one source's own earlier value is its history, not a disagreement", async () => {
    await merge({ value: "investor", source_slug: "meetings/c", validFrom: "2026-06-15" });
    const r = await merge({ value: "founder", source_slug: "meetings/c", validFrom: "2026-05-01" });
    expect(r.conflict).toBeUndefined();
    expect(await findOntologyConflicts(storage, SCOPE)).toEqual([]);
    expect(await pairs()).toEqual([]);
    expect((await getOntology(storage, ENTITY, { ...SCOPE, asof: "2026-05-20" })).map((v) => v.value)).toEqual(["founder"]);
  });

  it("a newer value ends every older one that stands, so an old conflict does not stay", async () => {
    await merge({ value: "investor", source_slug: "meetings/c", validFrom: "2026-06-15" });
    await merge({ value: "founder", source_slug: "meetings/d", validFrom: "2026-05-01" });
    await merge({ value: "advisor", source_slug: "meetings/e", validFrom: "2026-07-01" });
    expect(await openValues()).toEqual(["advisor"]);
    expect(await findOntologyConflicts(storage, SCOPE)).toEqual([]);
  });

  it("saying the older value again today settles it, from the same source too", async () => {
    await merge({ value: "investor", source_slug: "meetings/c", validFrom: "2026-06-15" });
    await merge({ value: "founder", source_slug: "meetings/d", validFrom: "2026-05-01" });
    await merge({ value: "founder", source_slug: "meetings/d", validFrom: "2026-07-01" });
    expect(await openValues()).toEqual(["founder"]);
    expect((await getOntology(storage, ENTITY, { ...SCOPE, asof: "2026-06-20" })).map((v) => v.value)).toEqual(["investor"]);
    expect((await getOntology(storage, ENTITY, { ...SCOPE, asof: "2026-05-20" })).map((v) => v.value)).toEqual(["founder"]);
  });

  it("a less trusted writer ends nothing the owner said", async () => {
    const agent = { principal: "client:app" };
    await merge({ value: "investor", source_slug: "meetings/c", validFrom: "2026-06-15", ...agent });
    await merge({ value: "founder", source_slug: "meetings/d", validFrom: "2026-05-01" });
    // Newer than both: it ends the app's own value and not the owner's.
    await merge({ value: "advisor", source_slug: "meetings/e", validFrom: "2026-07-01", ...agent });
    expect(await openValues()).toEqual(["founder", "advisor"]);
    expect((await pairs()).map((p) => [p.a_text, p.b_text])).toContainEqual(["role: founder", "role: advisor"]);
    // Nor by giving the owner's value an end.
    await merge({ value: "founder", source_slug: "meetings/d", validFrom: "2026-05-01", validTo: "2026-06-01", ...agent });
    expect(await openValues()).toContain("founder");
  });

  it("a pair answered with both are right is not reported again", async () => {
    await merge({ value: "investor", source_slug: "meetings/c", validFrom: "2026-06-15" });
    await merge({ value: "founder", source_slug: "meetings/d", validFrom: "2026-05-01" });
    await storage.engine().query("UPDATE synth_contradictions SET reviewed_at = now()");
    expect(await findOntologyConflicts(storage, SCOPE)).toEqual([]);
  });
});

describe("periods", () => {
  it("keeps a value with an end as a period and ends nothing else", async () => {
    await merge({ value: "cto", source_slug: "meetings/a", validFrom: "2024-01-01" });
    const spell = { value: "consultant", source_slug: "meetings/b", validFrom: "2025-02-01", validTo: "2025-04-01" };
    expect((await merge(spell)).action).toBe("inserted");
    expect((await merge(spell)).action).toBe("noop");
    const at = async (asof?: string) => (await getOntology(storage, ENTITY, { ...SCOPE, ...(asof ? { asof } : {}) })).map((v) => v.value);
    expect([await at("2025-01-01"), await at("2025-03-01"), await at("2025-05-01"), await at()]).toEqual([["cto"], ["consultant"], ["cto"], ["cto"]]);
    expect(await findOntologyConflicts(storage, SCOPE)).toEqual([]);
  });

  it("the current value with an end date ends", async () => {
    const first = await merge({ value: "cto", source_slug: "meetings/a", validFrom: "2024-01-01" });
    const r = await merge({ value: "cto", source_slug: "meetings/b", validTo: "2025-06-30" });
    expect(r).toMatchObject({ action: "ended", factId: Number(first.factId) });
    expect(await getOntology(storage, ENTITY, SCOPE)).toEqual([]);
    expect((await getOntology(storage, ENTITY, { ...SCOPE, asof: "2025-01-01" })).map((v) => v.valid_to)).toEqual(["2025-06-30"]);
  });

  it("an end without a start is refused when nothing is there to end", async () => {
    await expect(merge({ value: "cto", source_slug: "meetings/b", validTo: "2025-06-30" })).rejects.toThrow("an end date alone");
  });

  // Value: protects=since when something has been true; fails_when=the same value with an earlier start is taken for a
  // repetition; why_new=CTO since 2022 said after CTO since 2024 was dropped; seam=none
  it("an earlier start of the same value is kept", async () => {
    await merge({ value: "cto", source_slug: "meetings/a", validFrom: "2024-01-01" });
    for (const source_slug of ["meetings/a", "meetings/b"]) {
      await merge({ value: "cto", source_slug, validFrom: source_slug === "meetings/a" ? "2022-01-01" : "2021-01-01" });
      await merge({ value: "cto", source_slug, validFrom: source_slug === "meetings/a" ? "2022-01-01" : "2021-01-01" });
    }
    const at = async (asof: string) => (await getOntology(storage, ENTITY, { ...SCOPE, asof })).map((v) => v.value);
    expect([await at("2022-06-01"), await at("2021-06-01"), await at("2020-06-01")]).toEqual([["cto"], ["cto"], []]);
    expect((await storage.engine().query<{ n: number }>("SELECT count(*)::int AS n FROM entity_facts")).rows[0]!.n).toBe(3);
  });
});

/** What a second reading of these rules found (each one was wrong before). */
describe("dates, ties and who decides", () => {
  const at = async (asof?: string) => (await getOntology(storage, ENTITY, { ...SCOPE, ...(asof ? { asof } : {}) })).map((v) => v.value);
  const disputed = async () => (await findOntologyConflicts(storage, SCOPE)).map((c) => c.values.map((v) => v.value).sort());
  const waiting = async () => (await conflictsToReview(storage.engine(), { held: { except: [] }, owner: true }, { limit: 20 })).map((c) => [c.a.text, c.b.text].map((t) => t.replace("role: ", "")).sort());

  // Value: protects=what is true today; fails_when=a value planned for later ends the present one now; why_new=the shared
  // end rule stops at today; seam=none
  it("a change planned for later leaves the present value until that day, in either order of writing", async () => {
    await merge({ value: "cto", source_slug: "meetings/a", validFrom: "2020-01-01" });
    await merge({ value: "ceo", source_slug: "meetings/b", validFrom: "2099-06-01" });
    expect([await at(), await at("2099-05-31"), await at("2099-06-01")]).toEqual([["cto"], ["cto"], ["ceo"]]);
    // A value that starts today takes the place of the present one, and the planned one still follows.
    await merge({ value: "cfo", source_slug: "meetings/c" });
    expect([await at(), await at("2099-05-31"), await at("2099-06-01"), await at("2021-01-01")]).toEqual([["cfo"], ["cfo"], ["ceo"], ["cto"]]);
    expect(await disputed()).toEqual([]);
  });

  it("the planned value may begin earlier than it was first said, from the same source too", async () => {
    await merge({ value: "cto", source_slug: "meetings/a", validFrom: "2020-01-01" });
    await merge({ value: "ceo", source_slug: "meetings/b", validFrom: "2099-06-01" });
    await merge({ value: "ceo", source_slug: "meetings/b", validFrom: "2022-01-01" });
    expect([await at("2021-01-01"), await at(), await at("2099-07-01")]).toEqual([["cto"], ["ceo"], ["ceo"]]);
    await storage.engine().query("DELETE FROM entity_facts");
    await merge({ value: "ceo", source_slug: "meetings/b", validFrom: "2099-06-01" });
    await merge({ value: "ceo", source_slug: "meetings/b" });
    expect([await at("2021-01-01"), await at(), await at("2099-07-01")]).toEqual([[], ["ceo"], ["ceo"]]);
  });

  it("an accepted proposal for a later day leaves the present value until that day", async () => {
    await merge({ value: "cto", source_slug: "meetings/a", validFrom: "2020-01-01" });
    const r = await merge({ value: "ceo", source_slug: "meetings/b", validFrom: "2099-06-01", principal: "client:app" });
    expect((await decideTrustProposal(storage.engine(), r.contested!.proposal_id, "accept", "operator")).status).toBe("accepted");
    expect([await at(), await at("2099-06-01")]).toEqual([["cto"], ["ceo"]]);
  });

  it("a corrected end date is taken, and the same one again is a repetition", async () => {
    const spell = { value: "consultant", source_slug: "meetings/a", validFrom: "2020-01-01" };
    const first = await merge({ ...spell, validTo: "2021-01-01" });
    expect(await merge({ ...spell, validTo: "2023-01-01" })).toMatchObject({ action: "ended", factId: first.factId });
    expect((await merge({ ...spell, validTo: "2023-01-01" })).action).toBe("noop");
    expect([await at("2022-06-01"), await at("2023-06-01")]).toEqual([["consultant"], []]);
    // A less trusted writer does not move the owner's end; what it says is kept beside it.
    expect((await merge({ ...spell, validTo: "2024-01-01", principal: "client:app" })).action).toBe("inserted");
    expect((await storage.engine().query<{ d: string }>("SELECT valid_until::text AS d FROM entity_facts WHERE id = $1", [first.factId])).rows).toEqual([{ d: "2023-01-01" }]);
    expect((await storage.engine().query<{ n: number }>("SELECT count(*)::int AS n FROM entity_facts")).rows[0]!.n).toBe(2);
  });

  it("two sources that say different things from the same day on are asked about; neither wins", async () => {
    for (const validFrom of ["2020-01-01", undefined]) {
      await storage.engine().query("DELETE FROM entity_facts");
      const day = validFrom ? { validFrom } : {};
      await merge({ value: "advisor", source_slug: "meetings/a", ...day });
      expect(await merge({ value: "investor", source_slug: "meetings/b", ...day })).toMatchObject({ action: "inserted", conflict: true });
      expect(await disputed()).toEqual([["advisor", "investor"]]);
      expect(await waiting()).toContainEqual(["advisor", "investor"]);
    }
  });

  it("one source correcting itself for the same day replaces the value, which then never held", async () => {
    await merge({ value: "advisor", source_slug: "meetings/a", validFrom: "2020-01-01" });
    expect((await merge({ value: "investor", source_slug: "meetings/a", validFrom: "2020-01-01" })).action).toBe("superseded_prior");
    expect([await at("2020-06-01"), await disputed()]).toEqual([["investor"], []]);
    expect((await storage.engine().query<{ d: string }>("SELECT valid_until::text AS d FROM entity_facts WHERE value = 'advisor'")).rows).toEqual([{ d: "2020-01-01" }]);
  });

  // Value: protects=the advice does what it says; fails_when=the value that stands already is confirmed and nothing else
  // ends; why_new=it was a repetition before; seam=none
  it("a confirmed value ends the others that stand, whichever it is, and keeps its own start", async () => {
    for (const right of ["advisor", "investor"]) {
      await storage.engine().query("DELETE FROM entity_facts");
      await merge({ value: "advisor", source_slug: "meetings/a", validFrom: "2025-01-01" });
      await merge({ value: "investor", source_slug: "meetings/b", validFrom: "2024-01-01" });
      expect(await disputed()).toHaveLength(1);
      // A less trusted writer confirms nothing against the owner.
      expect((await merge({ value: right, source_slug: "meetings/x", confirmed: true, principal: "client:app" })).conflict).toBe(true);
      expect(await disputed()).toHaveLength(1);
      await mergeOntologyFact(storage, { entitySlug: ENTITY, dimension: "role", value: right, sourceId: "default", confirmed: true });
      expect([right, await at(), await disputed(), await waiting()]).toEqual([right, [right], [], []]);
      expect((await getOntology(storage, ENTITY, SCOPE))[0]!.valid_from).toBe(right === "advisor" ? "2025-01-01" : "2024-01-01");
    }
  });

  it("when one of three values ends, the two that are left are asked about", async () => {
    await merge({ value: "b", source_slug: "meetings/b", validFrom: "2024-03-01" });
    await merge({ value: "a", source_slug: "meetings/a", validFrom: "2024-02-01" });
    await merge({ value: "c", source_slug: "meetings/c", validFrom: "2024-01-01" });
    expect((await waiting()).sort()).toEqual([["a", "b"], ["b", "c"]]);
    await merge({ value: "b", source_slug: "meetings/b", validTo: "2025-01-01" });
    expect([await disputed(), await waiting()]).toEqual([[["a", "c"]], [["a", "c"]]]);
    // A person's answer stands for the two it was given for.
    await storage.engine().query("UPDATE synth_contradictions SET reviewed_at = now() WHERE a_text LIKE '%c' AND b_text LIKE '%a'");
    expect(await disputed()).toEqual([]);
  });

  it("a value that ends later is in dispute until that day", async () => {
    await merge({ value: "advisor", source_slug: "meetings/a", validFrom: "2025-01-01" });
    await merge({ value: "investor", source_slug: "meetings/b", validFrom: "2024-01-01" });
    await merge({ value: "investor", source_slug: "meetings/b", validTo: "2099-01-01" });
    expect([await disputed(), await waiting()]).toEqual([[["advisor", "investor"]], [["advisor", "investor"]]]);
    await storage.engine().query("UPDATE entity_facts SET valid_until = CURRENT_DATE WHERE value = 'investor'");
    expect([await disputed(), await waiting()]).toEqual([[], []]);
  });

  it("the advice counts every disagreement and is given the values of a few, never one with a diary", async () => {
    for (let i = 0; i < 7; i++) {
      await merge({ entitySlug: `people/p${i}`, value: "advisor", source_slug: "meetings/a", validFrom: "2025-01-01" });
      await merge({ entitySlug: `people/p${i}`, value: "investor", source_slug: i === 0 ? "life/diary/2024-01-01" : "meetings/b", validFrom: "2024-01-01" });
    }
    const { total, conflicts } = await countOntologyConflicts(storage, { ...SCOPE, named: 5 });
    expect([total, conflicts.map((c) => c.entity_slug)]).toEqual([7, ["people/p1", "people/p2", "people/p3", "people/p4", "people/p5"]]);
  });
});
