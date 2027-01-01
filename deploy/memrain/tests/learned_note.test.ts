/**
 * The learned note fills itself and is announced: the cycle records what the
 * background runs produced, an owner's session starts with a count of what is
 * new, and "keep all" keeps what the owner was shown. With it, the line that
 * tells an agent the owner set a policy.
 * Value: protects=the Home figure and the note are right without a tool call, and a session line says counts only, to
 * the right reader; fails_when=the cycle records nothing or a member's private source, a line repeats what was
 * learned, reaches a member, stays after the note was read, or keep all keeps an unseen change or a question;
 * why_new=new phase, two new session lines, new arguments; seam=dispatchTool over PGLite.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { addFact } from "../src/core/facts.ts";
import { runCycleOnce } from "../src/core/cycle/index.ts";
import { purgePhase } from "../src/core/cycle/purge.ts";
import { selectTickPhases } from "../src/recipes/cycle.ts";
import { addRule, retireRule } from "../src/core/actions/policy.ts";
import { buildValueCard } from "../src/core/actions/value-card.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";

setDefaultTimeout(60_000);

let tmp: string;
let storage: Storage;
const auth = (memberId: string, sourceId: string): AuthInfo =>
  ({ token: `t-${memberId}`, clientId: `${memberId}-pat`, memberId, scopes: ["read", "write"], sourceId, allowedSources: [sourceId], isPublic: false });
const call = async (name: string, args: Record<string, unknown>, authInfo?: AuthInfo) =>
  JSON.parse((await dispatchTool(storage, { name, arguments: args }, authInfo ? { authInfo } : {})).content[0]!.text) as Record<string, any>;
const start = (who?: AuthInfo) => call("context_pack", { session_start: true }, who);
const night = () => runCycleOnce(storage.engine(), { phases: ["learned-note"] });
/** As the extractor writes it: a fact and the source it was read from. */
const learn = async (slug: string, text: string, source_id = "default") => {
  const fact = await addFact(storage, { entity_slug: slug, fact: text, source_id, written_by: "facts-extract" });
  await storage.engine().query(`INSERT INTO derived_origins (row_kind, row_id, origin_source_id) VALUES ('fact', $1, $2) ON CONFLICT DO NOTHING`, [String(fact.id), source_id]);
  return fact;
};
const recorded = async () => (await storage.engine().query<{ source_id: string; n: number }>(
  `SELECT source_id, count(*)::int AS n FROM learned_items GROUP BY 1 ORDER BY 1`)).rows;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-learned-note-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  const e = storage.engine();
  await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('own-zoe', 'other', '/own-zoe'), ('own-boss', 'other', '/own-boss')`);
  await e.query(`INSERT INTO members (id, personal_source_id) VALUES ('boss', 'own-boss'), ('zoe', 'own-zoe')`);
  await e.query(`INSERT INTO config (key, value) VALUES ('access.owner_member', 'boss')`);
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("the learned note fills itself", () => {
  it("a cycle records what was learned in the last week, once, and never from a member's private source", async () => {
    await learn("people/alice-example", "Alice-example moved to Lisbon-example");
    await learn("people/bob-example", "Bob-example sails", "own-boss");
    await learn("people/carol-example", "Carol-example has a secret", "own-zoe");
    await storage.engine().query(`UPDATE entity_facts SET written_at = now() - interval '3 days' WHERE entity_slug = 'people/alice-example'`);
    const first = await night();
    expect(first.phases.map((p) => [p.phase, p.status, p.detail])).toEqual([["learned-note", "ok", { recorded: 2 }]]);
    expect(await recorded()).toEqual([{ source_id: "default", n: 1 }, { source_id: "own-boss", n: 1 }]);
    expect((await night()).phases[0]!.detail).toEqual({ recorded: 0 });
    const card = await buildValueCard(storage.engine());
    expect(card.rows.find((r) => r.id === "learned_items")?.value).toMatchObject({ pending: 2 });
  });

  it("runs in every tick, after the steps that learn something", () => {
    const quiet = selectTickPhases({ inQuiet: true, synthPhases: ["enrich-thin"], connectorFactsEnabled: true, skipPhases: new Set() });
    expect(quiet.at(-1)).toBe("learned-note");
    expect(quiet).toContain("enrich-thin");
    expect(selectTickPhases({ inQuiet: false, synthPhases: [], skipPhases: new Set(["learned-note"]) })).not.toContain("learned-note");
  });
});

describe("the session line about the note", () => {
  it("gives the owner counts only, a member nothing, and goes once the note was listed", async () => {
    await storage.engine().query(`INSERT INTO synth_contradictions (pair_key, a_kind, a_ref, a_text, b_kind, b_ref, b_text, prompt_version, model_id, source_id)
      VALUES ('pk-q', 'page', 'notes/a', 'open question', 'page', 'notes/b', 'other side', 'v1', 'm', 'default')`);
    await night();
    const host = await start();
    expect(host.learned).toEqual({ count: 3, questions: 1 });
    expect(host.text).toContain("The brain learned 3 new things on its own since the user last looked (1 needs a yes or no).");
    for (const secret of ["open question", "secret"]) expect(host.text.split("The brain learned")[1].split("\n")[0]).not.toContain(secret);
    const owner = await start(auth("boss", "default"));
    expect(owner.learned).toEqual({ count: 2, questions: 1 });
    const member = await start(auth("zoe", "own-zoe"));
    expect(member.learned).toBeUndefined();
    expect(member.text).not.toContain("on its own");

    // One item is listed: the line is quiet until something newer is recorded, and the rest stays in the note.
    const seen = await call("learned", { limit: 1 });
    expect(seen.items.map((i: any) => [i.kind, i.new])).toEqual([["conflict_found", true]]);
    expect((await start()).learned).toBeUndefined();
    await learn("people/dan-example", "Dan-example plays chess");
    await night();
    expect((await start()).learned).toEqual({ count: 1, questions: 0 });
    expect((await call("learned", { limit: 1 })).items[0].new).toBe(false);
  });

  it("counts nothing that was withdrawn since", async () => {
    await call("learned", { limit: 50 });
    const gone = await learn("people/eve-example", "Eve-example left");
    await night();
    expect((await start()).learned?.count).toBe(1);
    await storage.engine().query(`UPDATE entity_facts SET forgotten_at = now() WHERE id = $1`, [gone.id]);
    expect((await start()).learned).toBeUndefined();
  });
});

describe("a long list", () => {
  it("is announced as more than 20, and goes after 60 days with its days still on file", async () => {
    await call("learned", { limit: 100 });
    for (let i = 0; i < 22; i++) await learn(`people/many-${i}-example`, `Many-example ${i} sings`);
    await night();
    const s = await start();
    expect(s.learned).toEqual({ count: 20, questions: 0, more: true });
    expect(s.text).toContain("The brain learned more than 20 new things on its own");
    const before = (await recorded()).reduce((n, r) => n + r.n, 0);
    for (const [table, at, slug] of [["learned_items", "happened_at", "subject_slug"], ["entity_facts", "written_at", "entity_slug"]] as const) {
      await storage.engine().query(`UPDATE ${table} SET ${at} = now() - interval '61 days' WHERE ${slug} IN ('people/many-0-example', 'people/many-1-example')`);
    }
    await storage.engine().query(`UPDATE learned_items SET happened_at = now() - interval '59 days' WHERE subject_slug = 'people/many-2-example'`);
    expect((await purgePhase(storage.engine())).purged_learned).toBe(2);
    expect((await recorded()).reduce((n, r) => n + r.n, 0)).toBe(before - 2);
    // The next night does not bring them back.
    expect((await night()).phases[0]!.detail).toEqual({ recorded: 0 });
  });
});

describe("keep all and the days", () => {
  it("keeps the changes a list showed, never an unseen one and never a question; the owner only", async () => {
    await call("learned", { limit: 50 });
    await learn("people/finn-example", "Finn-example cooks");
    await night();
    expect((await call("learned", { action: "keep", all: true }, auth("zoe", "own-zoe"))).error).toBe("permission_denied");
    expect((await call("learned", { action: "undo", all: true })).error).toBe("invalid_params");
    expect((await call("learned", { action: "keep", all: true, ids: [1] })).error).toBe("invalid_params");
    const kept = await call("learned", { action: "keep", all: true });
    expect(new Set(kept.results.map((r: any) => r.outcome))).toEqual(new Set(["kept"]));
    expect(kept.results.length).toBeGreaterThanOrEqual(3);
    const left = (await call("learned", { limit: 50 })).items;
    expect(left.map((i: any) => [i.kind, i.subject])).toEqual([["conflict_found", null], ["fact_added", "people/finn-example"]]);
    expect((await call("learned", { action: "days" })).days.reduce((n: number, d: any) => n + d.kept, 0)).toBe(kept.results.length);
  });
});

describe("the session line about the owner's policy", () => {
  it("no rules, no line; then how many rules this caller has, never what they say or another member's", async () => {
    const e = storage.engine();
    expect((await start()).policy).toBeUndefined();
    const base = { merchant: null, recipient: null, currency: null, max_amount: null, budget_window: null, budget_amount: null, enforce: false, member_id: null, approval: "default" } as const;
    const secret = await addRule(e, { ...base, verb: "spend", decision: "deny", merchant: "Acme-example", member_id: "boss" }, "test");
    const zoe = auth("zoe", "own-zoe");
    expect((await start(zoe)).policy).toBeUndefined();
    await addRule(e, { ...base, verb: "send", decision: "ask" }, "test");
    const seen = await start(zoe);
    expect(seen.policy).toEqual({ rules: 1, changed: expect.stringMatching(/^\d{4}-\d\d-\d\d$/) });
    expect(seen.text).toContain("The owner set 1 rule for what agents may do outside the brain.");
    expect(seen.text).toContain("policy_check");
    expect(JSON.stringify(seen)).not.toContain("Acme-example");
    expect((await start(auth("boss", "default"))).policy.rules).toBe(2);
    expect((await call("policy_check", {}, zoe)).rules.map((r: any) => r.verb)).toEqual(["send"]);
    // A quiet week later only the count is said; with every rule retired, nothing.
    await e.query(`UPDATE agent_policy_rules SET created_at = now() - interval '8 days'`);
    expect((await start(zoe)).policy).toEqual({ rules: 1, changed: null });
    for (const r of (await e.query<{ id: number }>(`SELECT id::int AS id FROM agent_policy_rules WHERE retired_at IS NULL`)).rows) await retireRule(e, r.id);
    expect((await start()).policy).toBeUndefined();
    expect(secret.replaced).toEqual([]);
  });
});
