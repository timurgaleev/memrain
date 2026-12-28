/**
 * G30 contradiction-probe widen — hermetic, injected SonnetFn (no Bedrock).
 *   - default pair generator now includes take/take (cross-slug) and take/fact
 *   - typed resolution proposals (supersede/debate/synthesize/manual)
 *   - verdict TTL cache stops re-spend on negatives
 *   - one trend row per run with a Wilson 95% CI
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import {
  probeContradictionsPhase,
  parseJudgment,
  classifyResolution,
  renderResolutionCommand,
  wilsonInterval,
  type CandidatePair,
} from "../src/core/synthesis/contradictions.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { listProbedContradictions } from "../src/core/insights.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { addMember } from "../src/core/members.ts";
import { addRule, setFolderRulesEnabled } from "../src/core/folder-rules.ts";
import { runWithIsolation } from "../src/core/member-isolation.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";

let tmp: string;
let storage: Storage;
let engine: Engine;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-contra-widen-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  engine = storage.engine();
});

afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

const countingSonnet = (text: string): { fn: SonnetFn; calls: () => number } => {
  let n = 0;
  const fn: SonnetFn = async () => {
    n += 1;
    return {
      text,
      modelId: "eu.anthropic.claude-sonnet-4-6",
      usage: { inputTokens: 100, outputTokens: 40 },
    };
  };
  return { fn, calls: () => n };
};

const NEGATIVE = `{"contradicts":false,"severity":"low","axis":"","confidence":0.2,"resolution_kind":"manual","resolution_command":""}`;
const POSITIVE = `{"contradicts":true,"severity":"high","axis":"stance","confidence":0.9,"resolution_kind":"","resolution_command":""}`;

async function seedTake(key: string, docId: string, claim: string, domain: string): Promise<void> {
  await engine.query(
    `INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, domain, model_id)
     VALUES ($1, $2, 'h', 'v1', $3, $4, 'm')`,
    [key, docId, claim, domain],
  );
}

async function seedDoc(id: string): Promise<void> {
  await engine.query(`INSERT INTO documents (id, source_path, source_id) VALUES ($1, $2, 'default')`, [
    id,
    `/vault/${id}.md`,
  ]);
}

describe("pure helpers", () => {
  it("parseJudgment picks up a valid resolution_kind and drops an invalid one", () => {
    const j = parseJudgment(
      `{"contradicts":true,"severity":"medium","axis":"timing","confidence":0.7,"resolution_kind":"debate"}`,
    );
    expect(j?.resolution_kind).toBe("debate");
    const bad = parseJudgment(
      `{"contradicts":true,"severity":"medium","axis":"t","confidence":0.7,"resolution_kind":"explode"}`,
    );
    expect(bad?.resolution_kind).toBe("");
  });

  it("classifyResolution: judge hint wins, else pair-shape defaults", () => {
    expect(classifyResolution({ a_kind: "fact", b_kind: "fact" }, "debate")).toBe("debate");
    expect(classifyResolution({ a_kind: "take", b_kind: "take" }, "")).toBe("debate");
    expect(classifyResolution({ a_kind: "take", b_kind: "fact" }, "")).toBe("supersede");
    expect(classifyResolution({ a_kind: "fact", b_kind: "fact" }, "")).toBe("synthesize");
  });

  it("renderResolutionCommand targets the take side for supersede", () => {
    const pair: CandidatePair = {
      a_ref: "tk-a",
      a_text: "a",
      b_ref: "42",
      b_text: "b",
      source_id: null,
      a_kind: "take",
      b_kind: "fact",
    };
    expect(renderResolutionCommand(pair, "supersede")).toContain("tk-a");
    expect(renderResolutionCommand(pair, "manual")).toContain("manual review");
  });

  it("wilsonInterval brackets the observed rate and degrades to [0,1] on zero trials", () => {
    const ci = wilsonInterval(3, 10);
    expect(ci.lower).toBeGreaterThan(0);
    expect(ci.lower).toBeLessThan(0.3);
    expect(ci.upper).toBeGreaterThan(0.3);
    expect(ci.upper).toBeLessThanOrEqual(1);
    expect(wilsonInterval(0, 0)).toEqual({ lower: 0, upper: 1 });
  });
});

describe("widened default pairs", () => {
  it("pairs same-domain takes across different source docs (take/take)", async () => {
    await seedDoc("da");
    await seedDoc("db");
    await seedTake("tk-a", "da", "rates will fall", "macro");
    await seedTake("tk-b", "db", "rates will rise", "macro");

    const s = countingSonnet(POSITIVE);
    const r = await probeContradictionsPhase(engine, { sonnetFn: s.fn });
    expect(r.judged).toBe(1);
    expect(r.contradictionsFound).toBe(1);
    const { rows } = await engine.query<{
      a_kind: string;
      b_kind: string;
      resolution_kind: string;
      resolution_command: string;
    }>(`SELECT a_kind, b_kind, resolution_kind, resolution_command FROM synth_contradictions`);
    expect(rows[0]?.a_kind).toBe("take");
    expect(rows[0]?.b_kind).toBe("take");
    // No judge hint → take/take defaults to debate.
    expect(rows[0]?.resolution_kind).toBe("debate");
    expect(rows[0]?.resolution_command.length).toBeGreaterThan(0);
  });

  it("pairs a take with a fact whose entity name appears in the claim (take/fact)", async () => {
    await seedDoc("dc");
    await seedTake("tk-c", "dc", "acme corp will dominate the market", "business");
    await engine.query(
      `INSERT INTO entity_facts (entity_slug, fact, written_by) VALUES ('companies/acme-corp', 'acme corp shut down', 'test')`,
    );

    const s = countingSonnet(POSITIVE);
    const r = await probeContradictionsPhase(engine, { sonnetFn: s.fn });
    expect(r.judged).toBe(1);
    const { rows } = await engine.query<{ a_kind: string; b_kind: string; resolution_kind: string }>(
      `SELECT a_kind, b_kind, resolution_kind FROM synth_contradictions`,
    );
    expect(rows[0]?.a_kind).toBe("take");
    expect(rows[0]?.b_kind).toBe("fact");
    expect(rows[0]?.resolution_kind).toBe("supersede");
  });
});

describe("the source of a take", () => {
  const CLAIM = "acme corp will dominate the market";

  /** A canonical take: its source_ref is a page slug, and no document has that id. */
  async function seedPageTake(key: string, slug: string, claim = CLAIM, domain: string | null = null): Promise<string> {
    await putPage(storage, { slug, markdown_body: "the page of a take", source_id: "team-x" });
    const r = await engine.query<{ id: string }>(
      `INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, domain, model_id, row_num)
       VALUES ($1, $2, 'h', 'v1', $3, $4, 'm', 1) RETURNING id::text AS id`, [key, slug, claim, domain]);
    return r.rows[0]!.id;
  }
  const seedFact = (sourceId: string) => engine.query(
    `INSERT INTO entity_facts (entity_slug, fact, written_by, source_id, visibility) VALUES ('companies/acme-corp', $1, 'test', $2, 'world')`,
    [`acme corp shut down (${sourceId})`, sourceId]);
  const stored = async () => (await engine.query<{ source_id: string; b_text: string }>(
    `SELECT source_id, b_text FROM synth_contradictions ORDER BY id`)).rows;

  beforeEach(async () => { await registerSource(engine, { id: "team-x", kind: "vault", pathPrefix: "/team-x" }); });

  // Value: protects=a take is paired only inside the source that owns it; fails_when=the owner is read from a document
  // named like the take's page slug, so every page take counts as the default source's; why_new=the takes above name documents.
  it("pairs a page's take with facts of the page's own source only", async () => {
    await seedPageTake("tk-page", "notes/acme-view");
    await seedFact("default");
    expect((await probeContradictionsPhase(engine, { sonnetFn: countingSonnet(POSITIVE).fn })).pairsScanned).toBe(0);
    await seedFact("team-x");
    await probeContradictionsPhase(engine, { sonnetFn: countingSonnet(POSITIVE).fn });
    expect(await stored()).toEqual([{ source_id: "team-x", b_text: "acme corp shut down (team-x)" }]);
    expect(await listProbedContradictions(storage, { sourceIds: ["team-x"] })).toHaveLength(1);
  });

  it("skips a take that has no owner source, and stamps a pair of page takes with their source", async () => {
    await seedTake("tk-gone", "no-such-document", CLAIM, "business");
    await seedTake("tk-gone-2", "no-such-document-2", "acme corp will fade", "business");
    await seedFact("default");
    expect((await probeContradictionsPhase(engine, { sonnetFn: countingSonnet(POSITIVE).fn })).pairsScanned).toBe(0);
    await seedPageTake("tk-p1", "notes/one", "rates will fall", "macro");
    await seedPageTake("tk-p2", "notes/two", "rates will rise", "macro");
    await probeContradictionsPhase(engine, { sonnetFn: countingSonnet(POSITIVE).fn });
    expect((await stored()).map((r) => r.source_id)).toEqual(["team-x"]);
  });

  // Value: protects=a finding the old rule stored under the wrong source is neither served nor kept; fails_when=the
  // reader trusts the stored source_id of a take side, or the probe leaves the row for other readers.
  it("does not serve a stored finding whose take belongs to another source, and the next probe removes it", async () => {
    await seedPageTake("tk-old", "notes/acme-view");
    await engine.query(`INSERT INTO entity_facts (id, entity_slug, fact, written_by, visibility) VALUES (1, 'people/x', 'one', 't', 'world'), (2, 'people/y', 'two', 't', 'world')`);
    await engine.query(
      `INSERT INTO synth_contradictions (pair_key, a_ref, a_kind, a_text, b_ref, b_kind, b_text, severity, axis, confidence, resolution_command, source_id, prompt_version, model_id)
       VALUES ('old', 'tk-old', 'take', $1, '1', 'fact', 'acme corp shut down', 'high', 'x', 0.9, '', 'default', 'v0', 'm'),
              ('facts', '1', 'fact', 'one', '2', 'fact', 'two', 'high', 'x', 0.9, '', 'default', 'v0', 'm')`, [CLAIM]);
    for (const opts of [{}, { sourceIds: ["default"] }, { sourceIds: ["default"], remote: true }]) {
      expect((await listProbedContradictions(storage, opts)).map((r) => r.a_text)).toEqual(["one"]);
    }
    await probeContradictionsPhase(engine, { sonnetFn: countingSonnet(NEGATIVE).fn });
    expect((await stored()).map((r) => r.b_text)).toEqual(["two"]);
  });

  // Value: protects=a take side passes the folder rules and the owner-only lineage as a fact side does; fails_when=the
  // reader tests fact and page sides alone, or passes a take_key where the SQL tests want a row id.
  it("withholds a take side a folder rule or an owner-only origin closes to the caller", async () => {
    const id = await seedPageTake("tk-shut", "closed/acme-view");
    await seedFact("team-x");
    await probeContradictionsPhase(engine, { sonnetFn: countingSonnet(POSITIVE).fn });
    const read = (remote: boolean) => listProbedContradictions(storage, { sourceIds: ["team-x"], ...(remote ? { remote } : {}) });
    expect(await read(true)).toHaveLength(1);

    // A take held by a person is read by the credentials that may read that holder, as in list_takes.
    const found = async (takesHolders?: string[]) => (JSON.parse((await dispatchTool(storage, { name: "find_contradictions", arguments: {} }, {
      authInfo: { token: "t", clientId: "c", scopes: ["read"], isPublic: false, sourceId: "team-x", ...(takesHolders ? { takesHolders } : {}) },
    })).content[0]!.text) as { probed: unknown[] }).probed.length;
    expect(await found()).toBe(1);
    await engine.query(`UPDATE synth_takes SET holder = 'people/alice' WHERE id = $1`, [id]);
    expect(await found()).toBe(0);
    expect(await found(["world", "people/alice"])).toBe(1);

    const who = { actor: "test", via: "cli" } as const;
    await addMember(engine, "alice", {}, who);
    await addRule(engine, { source: "team-x", prefix: "closed/", readers: ["member:alice"] }, who);
    await setFolderRulesEnabled(engine, true, who, { MEMRAIN_INTERNAL_TOKEN: "test-internal" });
    const as = (identity: string[]) => runWithIsolation(null, { identity, revision: 1 }, () => read(true));
    expect(await as(["member:alice"])).toHaveLength(1);
    expect(await as([])).toHaveLength(0);

    await registerSource(engine, { id: "vault-o", kind: "vault", pathPrefix: "/vault-o" });
    await engine.query(`UPDATE sources SET owner_only = true WHERE id = 'vault-o'`);
    await engine.query(`INSERT INTO derived_origins (row_kind, row_id, origin_source_id) VALUES ('take', $1, 'vault-o')`, [id]);
    expect(await read(true)).toHaveLength(0);
    expect(await read(false)).toHaveLength(1);
  });
});

// Value: protects=a page switched to "no model reads" takes the facts it gave earlier out of the paid probe, on both
// fact streams; fails_when=the fact side is read without the opt-out rule the take side has.
describe("facts of a page that opted out later", () => {
  it("are not paired with another fact or a take", async () => {
    await seedDoc("doc_a");
    await seedTake("tk-bob", "doc_a", "Bob Stone lives in Rome", "people");
    await engine.query(`INSERT INTO entity_facts (entity_slug, fact, written_by, source_slug) VALUES
      ('people/bob-stone', 'lives in Paris', 't', 'notes/bob'), ('people/bob-stone', 'lives in Lyon', 't', NULL)`);
    await putPage(storage, { slug: "notes/bob", markdown_body: "Bob lives in Paris" });
    const texts = async () => {
      const sent: string[] = [];
      await probeContradictionsPhase(engine, { sonnetFn: async (input) => {
        sent.push(JSON.stringify(input));
        return { text: NEGATIVE, modelId: "eu.anthropic.claude-sonnet-4-6", usage: { inputTokens: 1, outputTokens: 1 } };
      } });
      await engine.query(`DELETE FROM synth_contradiction_verdicts`);
      return sent;
    };
    expect((await texts()).filter((t) => t.includes("Paris"))).toHaveLength(2);
    await putPage(storage, { slug: "notes/bob", compiled_truth: { facts_extraction: false } });
    const after = await texts();
    expect(after.filter((t) => t.includes("Paris"))).toEqual([]);
    expect(after.filter((t) => t.includes("Lyon"))).toHaveLength(1);
  });
});

describe("verdict TTL cache", () => {
  it("caches a negative verdict so the pair is not re-judged", async () => {
    await engine.query(
      `INSERT INTO entity_facts (entity_slug, fact, written_by) VALUES ('people/bob', 'bob lives in paris', 'test')`,
    );
    await engine.query(
      `INSERT INTO entity_facts (entity_slug, fact, written_by) VALUES ('people/bob', 'bob lives in lyon', 'test')`,
    );

    const s = countingSonnet(NEGATIVE);
    const r1 = await probeContradictionsPhase(engine, { sonnetFn: s.fn });
    expect(r1.judged).toBe(1);
    expect(s.calls()).toBe(1);

    const r2 = await probeContradictionsPhase(engine, { sonnetFn: s.fn });
    expect(r2.cacheHits).toBe(1);
    expect(r2.judged).toBe(0);
    expect(s.calls()).toBe(1); // no re-spend
  });

  it("treats an expired verdict as a miss", async () => {
    await engine.query(
      `INSERT INTO entity_facts (entity_slug, fact, written_by) VALUES ('people/eve', 'eve is a founder', 'test')`,
    );
    await engine.query(
      `INSERT INTO entity_facts (entity_slug, fact, written_by) VALUES ('people/eve', 'eve is an investor', 'test')`,
    );
    const s = countingSonnet(NEGATIVE);
    await probeContradictionsPhase(engine, { sonnetFn: s.fn });
    await engine.query(`UPDATE synth_contradiction_verdicts SET expires_at = now() - interval '1 day'`);
    const r = await probeContradictionsPhase(engine, { sonnetFn: s.fn });
    expect(r.judged).toBe(1);
    expect(s.calls()).toBe(2);
  });
});

describe("trend rows", () => {
  it("writes one synth_contradiction_runs row per run with a Wilson CI", async () => {
    await seedDoc("dd");
    await seedDoc("de");
    await seedTake("tk-d", "dd", "the plan will work", "ops");
    await seedTake("tk-e", "de", "the plan will fail", "ops");

    const s = countingSonnet(POSITIVE);
    const r = await probeContradictionsPhase(engine, { sonnetFn: s.fn });
    expect(r.runId).toBeDefined();
    const { rows } = await engine.query<{
      run_id: string;
      judged: number;
      found: number;
      wilson_ci_lower: number;
      wilson_ci_upper: number;
    }>(`SELECT run_id, judged, found, wilson_ci_lower, wilson_ci_upper FROM synth_contradiction_runs`);
    expect(rows.length).toBe(1);
    expect(rows[0]?.run_id).toBe(r.runId!);
    expect(Number(rows[0]?.judged)).toBe(1);
    expect(Number(rows[0]?.found)).toBe(1);
    expect(Number(rows[0]?.wilson_ci_upper)).toBeLessThanOrEqual(1);
    expect(Number(rows[0]?.wilson_ci_lower)).toBeGreaterThan(0);
  });
});
