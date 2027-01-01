/**
 * MCP `learned`: the note of what the background runs produced, with keep and
 * undo by id through the owning paths.
 * Value: protects=undo reverses through the path that owns each change (fact withdrawn, take rejected, page
 * reverted only when unedited since, duplicate pair rejected) and keep hides an item from the next note, for the
 * owner only; fails_when=an undo skips the owning path, reverts an edited page, decides twice, a kept item comes
 * back, or a non-owner credential reads the note; why_new=new tool and table; seam=dispatchTool over PGLite.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { findDuplicateGroups, scanEntityNeighborhood } from "../src/core/entity-duplicates.ts";
import { addFact } from "../src/core/facts.ts";
import { putPage } from "../src/core/pages.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";

let tmp: string;
let storage: Storage;

async function call(args: Record<string, unknown>, authInfo?: AuthInfo) {
  const r = await dispatchTool(storage, { name: "learned", arguments: args }, authInfo ? { authInfo } : {});
  return { r, body: JSON.parse(r.content[0]!.text) as Record<string, any> };
}

const ids: Record<string, number> = {};
const itemOf = (items: Array<Record<string, any>>, kind: string, pred: (i: Record<string, any>) => boolean = () => true) =>
  items.find((i) => i.kind === kind && pred(i));

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-mcp-learned-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  const e = storage.engine();
  // An extractor's fact, and one the user typed (never in the note).
  ids.extracted = Number((await addFact(storage, { entity_slug: "people/alice-example", fact: "Alice-example moved to Lisbon-example", written_by: "facts-extract", visibility: "world" })).id);
  ids.typed = Number((await addFact(storage, { entity_slug: "people/alice-example", fact: "Alice-example likes tea", written_by: "operator" })).id);
  // A proposed take drawn from a document.
  await e.query(`INSERT INTO documents (id, source_path, source_id) VALUES ('doc-1', '/vault/doc-1.md', 'default')`);
  await e.query(`INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, model_id) VALUES ('take-1', 'doc-1', 'h', 'v1', 'Rates will fall next year', 'm')`);
  // Two facts the probe flagged as conflicting.
  ids.older = Number((await addFact(storage, { entity_slug: "people/bob-example", fact: "Bob-example lives in Porto-example", written_by: "facts-extract" })).id);
  ids.newer = Number((await addFact(storage, { entity_slug: "people/bob-example", fact: "Bob-example lives in Faro-example", written_by: "facts-extract" })).id);
  await e.query(`INSERT INTO synth_contradictions (pair_key, a_kind, a_ref, a_text, b_kind, b_ref, b_text, prompt_version, model_id, source_id)
    VALUES ('pk-1', 'fact', $1, 'lives in Porto-example', 'fact', $2, 'lives in Faro-example', 'v1', 'm', 'default')`, [String(ids.older), String(ids.newer)]);
  // Two pages the enrichment pass filled: one left alone, one edited after.
  await putPage(storage, { slug: "people/carol-example", type: "person", markdown_body: "Carol-example.", written_by: "test" });
  await putPage(storage, { slug: "people/carol-example", type: "person", markdown_body: "Carol-example. Works at acme-example.", written_by: "enrichment" });
  await putPage(storage, { slug: "people/dan-example", type: "person", markdown_body: "Dan-example.", written_by: "test" });
  await putPage(storage, { slug: "people/dan-example", type: "person", markdown_body: "Dan-example. Plays chess.", written_by: "enrichment" });
  await putPage(storage, { slug: "people/dan-example", type: "person", markdown_body: "Dan-example. Plays chess and go.", written_by: "operator" });
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("MCP learned", () => {
  it("lists what the runs produced, with stable ids, and only automatic writes", async () => {
    const { r, body } = await call({ limit: 50 });
    expect(r.isError).toBeFalsy();
    const items = body.items as Array<Record<string, any>>;
    expect(itemOf(items, "fact_added", (i) => i.target.fact_id === ids.extracted)?.summary).toContain("Lisbon-example");
    expect(itemOf(items, "fact_added", (i) => i.target.fact_id === ids.typed)).toBeUndefined();
    expect(itemOf(items, "take_proposed")?.target.take_key).toBe("take-1");
    expect(itemOf(items, "conflict_found")?.target).toMatchObject({ a_ref: String(ids.older), b_ref: String(ids.newer) });
    expect(itemOf(items, "page_filled", (i) => i.subject === "people/carol-example")).toBeDefined();
    // Questions come before changes.
    expect(items.findIndex((i) => i.kind === "conflict_found")).toBeLessThan(items.findIndex((i) => i.kind === "fact_added"));
    // A second read gives the same ids.
    const again = (await call({ limit: 50 })).body.items as Array<Record<string, any>>;
    expect(again.map((i) => i.id).sort()).toEqual(items.map((i) => i.id).sort());
  });

  it("undo withdraws a fact, rejects a take and reverts an unedited filled page; keep hides an item", async () => {
    const items = (await call({ limit: 50 })).body.items as Array<Record<string, any>>;
    const fact = itemOf(items, "fact_added", (i) => i.target.fact_id === ids.extracted)!;
    const take = itemOf(items, "take_proposed")!;
    const carol = itemOf(items, "page_filled", (i) => i.subject === "people/carol-example")!;
    const dan = itemOf(items, "page_filled", (i) => i.subject === "people/dan-example")!;

    const dry = await call({ action: "undo", ids: [carol.id], dry_run: true });
    expect(dry.body.results).toEqual([expect.objectContaining({ id: carol.id, outcome: "would_undo" })]);
    expect((await storage.engine().query<{ n: number }>(`SELECT max(version_n)::int AS n FROM page_versions WHERE slug = 'people/carol-example'`)).rows[0]!.n).toBe(2);

    const { body } = await call({ action: "undo", ids: [fact.id, take.id, carol.id, dan.id], reason: "wrong" });
    const by = new Map((body.results as Array<Record<string, any>>).map((x) => [x.id, x]));
    expect(by.get(fact.id)!.outcome).toBe("undone");
    expect(by.get(take.id)!.outcome).toBe("undone");
    expect(by.get(carol.id)!.outcome).toBe("undone");
    expect(by.get(dan.id)).toMatchObject({ outcome: "refused" });
    expect(by.get(dan.id)!.detail).toContain("edited since");

    const e = storage.engine();
    expect((await e.query<{ f: string | null }>(`SELECT forgotten_at::text AS f FROM entity_facts WHERE id = $1`, [ids.extracted])).rows[0]!.f).not.toBeNull();
    expect((await e.query<{ s: string }>(`SELECT status AS s FROM synth_takes WHERE take_key = 'take-1'`)).rows[0]!.s).toBe("rejected");
    expect((await e.query<{ b: string }>(`SELECT markdown_body AS b FROM pages WHERE slug = 'people/carol-example'`)).rows[0]!.b).toBe("Carol-example.");
    expect((await e.query<{ b: string }>(`SELECT markdown_body AS b FROM pages WHERE slug = 'people/dan-example'`)).rows[0]!.b).toContain("and go");

    // Nothing is decided twice.
    expect((await call({ action: "undo", ids: [fact.id] })).body.results[0].outcome).toBe("already_undone");

    // Keep answers the conflict and hides it from the next note.
    const conflict = itemOf(items, "conflict_found")!;
    expect((await call({ action: "keep", ids: [conflict.id] })).body.results[0].outcome).toBe("answered");
    const next = (await call({ limit: 50 })).body.items as Array<Record<string, any>>;
    expect(next.map((i) => i.id)).not.toContain(conflict.id);
    expect(next.map((i) => i.id)).not.toContain(fact.id);
    expect(next.map((i) => i.id)).toContain(dan.id);
  });

  it("an undo or keep that stopped after its mark is finished by the same call again", async () => {
    const e = storage.engine();
    const lone = Number((await addFact(storage, { entity_slug: "people/hal-example", fact: "Hal-example moved to Braga-example", written_by: "facts-extract" })).id);
    await putPage(storage, { slug: "people/ida-example", type: "person", markdown_body: "Ida-example.", written_by: "test" });
    await putPage(storage, { slug: "people/ida-example", type: "person", markdown_body: "Ida-example. Sings.", written_by: "enrichment" });
    await e.query(`INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, model_id) VALUES ('take-2', 'doc-1', 'h', 'v1', 'Rents will rise', 'm'), ('take-3', 'doc-1', 'h', 'v1', 'Rents will fall', 'm')`);
    const a = Number((await addFact(storage, { entity_slug: "people/jo-example", fact: "Jo-example lives in Evora-example", written_by: "facts-extract" })).id);
    const b = Number((await addFact(storage, { entity_slug: "people/jo-example", fact: "Jo-example lives in Lagos-example", written_by: "facts-extract" })).id);
    await e.query(`INSERT INTO synth_contradictions (pair_key, a_kind, a_ref, a_text, b_kind, b_ref, b_text, prompt_version, model_id, source_id)
      VALUES ('pk-stop', 'fact', $1, 'lives in Evora-example', 'fact', $2, 'lives in Lagos-example', 'v1', 'm', 'default')`, [String(a), String(b)]);
    const items = (await call({ limit: 100 })).body.items as Array<Record<string, any>>;
    const undone = [
      itemOf(items, "fact_added", (i) => i.target.fact_id === lone)!, itemOf(items, "page_filled", (i) => i.subject === "people/ida-example")!,
      itemOf(items, "take_proposed", (i) => i.target.take_key === "take-2")!, itemOf(items, "conflict_found", (i) => i.target.b_ref === String(b))!,
    ].map((i) => i.id as number);
    const kept = itemOf(items, "take_proposed", (i) => i.target.take_key === "take-3")!.id as number;
    // Marked, then the process stopped: nothing was undone or accepted.
    await e.query(`UPDATE learned_items SET state = 'undone', decided_at = now() WHERE id = ANY($1::bigint[])`, [undone]);
    await e.query(`UPDATE learned_items SET state = 'kept', decided_at = now() WHERE id = $1`, [kept]);
    const outcomes = async (action: string, ids: number[]) => ((await call({ action, ids })).body.results as Array<{ outcome: string }>).map((r) => r.outcome);
    expect(await outcomes("undo", undone)).toEqual(["undone", "undone", "undone", "undone"]);
    expect(await outcomes("keep", [kept])).toEqual(["kept"]);
    const live = await e.query<{ id: number }>(`SELECT id::int AS id FROM entity_facts WHERE id = ANY($1::bigint[]) AND forgotten_at IS NULL`, [[lone, a, b]]);
    expect(live.rows.map((r) => r.id)).toEqual([a]);
    expect((await e.query<{ b: string }>(`SELECT markdown_body AS b FROM pages WHERE slug = 'people/ida-example'`)).rows[0]!.b).toBe("Ida-example.");
    expect((await e.query<{ s: string }>(`SELECT status AS s FROM synth_takes WHERE take_key IN ('take-2', 'take-3') ORDER BY take_key`)).rows.map((r) => r.s)).toEqual(["rejected", "accepted"]);
    // Finished now, so a third call decides nothing.
    expect(await outcomes("undo", undone)).toEqual(["already_undone", "already_undone", "already_undone", "already_undone"]);
    expect(await outcomes("keep", [kept])).toEqual(["already_kept"]);
  });

  it("a question is listed even behind more newer changes than one read looks at", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO synth_contradictions (pair_key, a_kind, a_ref, a_text, b_kind, b_ref, b_text, prompt_version, model_id, source_id, generated_at)
      VALUES ('pk-old', 'page', 'notes/a', 'old question', 'page', 'notes/b', 'other side', 'v1', 'm', 'default', now() - interval '20 hours')`);
    await e.query(`WITH f AS (INSERT INTO entity_facts (entity_slug, source_id, fact, written_by, written_at)
        SELECT 'people/many-example', 'default', 'Fact number ' || n, 'test-bulk', now() FROM generate_series(1, 520) n RETURNING id)
      INSERT INTO learned_items (source_id, kind, target_key, subject_slug, happened_at) SELECT 'default', 'fact_added', id::text, 'people/many-example', now() FROM f`);
    try {
      const { body } = await call({ limit: 10 });
      expect(body.items.map((i: any) => String(i.summary)).join()).toContain("old question");
    } finally {
      await e.query(`DELETE FROM learned_items WHERE subject_slug = 'people/many-example'`);
      await e.query(`DELETE FROM entity_facts WHERE written_by = 'test-bulk'`);
      await e.query(`DELETE FROM synth_contradictions WHERE pair_key = 'pk-old'`);
    }
  });

  it("a conflict with one side already withdrawn is gone, and undoing it never takes the other side too", async () => {
    const e = storage.engine();
    const older = Number((await addFact(storage, { entity_slug: "people/bob-example", fact: "Bob-example works at Acme-example", written_by: "facts-extract" })).id);
    const newer = Number((await addFact(storage, { entity_slug: "people/bob-example", fact: "Bob-example works at Globex-example", written_by: "facts-extract" })).id);
    await e.query(`INSERT INTO synth_contradictions (pair_key, a_kind, a_ref, a_text, b_kind, b_ref, b_text, prompt_version, model_id, source_id)
      VALUES ('pk-gone', 'fact', $1, 'works at Acme-example', 'fact', $2, 'works at Globex-example', 'v1', 'm', 'default')`, [String(older), String(newer)]);
    const list = async () => (await call({ limit: 100, kinds: ["conflict_found"] })).body.items as Array<Record<string, any>>;
    const item = (await list()).find((i) => i.target.b_ref === String(newer))!;
    expect(item).toBeDefined();
    await e.query(`UPDATE entity_facts SET forgotten_at = now() WHERE id = $1`, [older]);
    expect((await list()).map((i) => i.id)).not.toContain(item.id);
    expect((await call({ action: "undo", ids: [item.id] })).body.results[0]).toMatchObject({ outcome: "refused", detail: expect.stringContaining("no conflict left") });
    expect((await e.query<{ live: boolean }>(`SELECT forgotten_at IS NULL AS live FROM entity_facts WHERE id = $1`, [newer])).rows[0]!.live).toBe(true);
  });

  it("lists likely duplicate people created in the window; undo records them as different", async () => {
    await putPage(storage, { slug: "people/eve-example", type: "person", title: "Eve Example", compiled_truth: { email: "eve@example.com" }, markdown_body: "Eve-example.", written_by: "test" });
    await putPage(storage, { slug: "people/eve-example-2", type: "person", title: "Eve Example", compiled_truth: { email: "eve@example.com" }, markdown_body: "Eve.", written_by: "test" });
    const items = (await call({ limit: 50, kinds: ["duplicate_to_confirm"] })).body.items as Array<Record<string, any>>;
    const dup = items.find((i) => (i.target.members as string[]).includes("people/eve-example-2"));
    expect(dup).toBeDefined();
    expect((await call({ action: "undo", ids: [dup!.id] })).body.results[0].outcome).toBe("answered");
    const rej = await storage.engine().query<{ n: number }>(`SELECT count(*)::int AS n FROM entity_dedupe_rejections WHERE b_slug = 'people/eve-example-2' OR a_slug = 'people/eve-example-2'`);
    expect(rej.rows[0]!.n).toBe(1);
  });

  it("a take the owner answered elsewhere keeps that answer, whatever is done with the old item", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, model_id) VALUES ('take-no', 'doc-1', 'h', 'v1', 'Oil will rise', 'm'), ('take-yes', 'doc-1', 'h', 'v1', 'Oil will fall', 'm')`);
    const items = (await call({ limit: 100, kinds: ["take_proposed"] })).body.items as Array<Record<string, any>>;
    const [no, yes] = ["take-no", "take-yes"].map((k) => itemOf(items, "take_proposed", (i) => i.target.take_key === k)!.id as number);
    await e.query(`UPDATE synth_takes SET status = CASE take_key WHEN 'take-no' THEN 'rejected' ELSE 'accepted' END WHERE take_key IN ('take-no', 'take-yes')`);
    expect(((await call({ action: "keep", all: true, kinds: ["take_proposed"] })).body.results as Array<{ id: number }>).map((r) => r.id)).not.toContain(no);
    expect((await call({ action: "keep", ids: [no] })).body.results[0]).toMatchObject({ outcome: "refused", detail: expect.stringContaining("already answered") });
    expect((await call({ action: "undo", ids: [yes] })).body.results[0].outcome).toBe("refused");
    expect((await e.query<{ s: string }>(`SELECT status AS s FROM synth_takes WHERE take_key IN ('take-no', 'take-yes') ORDER BY take_key`)).rows.map((r) => r.s)).toEqual(["rejected", "accepted"]);
  });

  it("an answer and what it changes are saved together, and the same answer twice at once acts once", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO synth_contradictions (pair_key, a_kind, a_ref, a_text, b_kind, b_ref, b_text, prompt_version, model_id, source_id)
      VALUES ('pk-one', 'page', 'notes/a', 'one side of it', 'page', 'notes/b', 'other side', 'v1', 'm', 'default')`);
    const fact = Number((await addFact(storage, { entity_slug: "people/kim-example", fact: "Kim-example moved to Porto-example", written_by: "facts-extract" })).id);
    const items = (await call({ limit: 100 })).body.items as Array<Record<string, any>>;
    const conflict = items.find((i) => String(i.summary).includes("one side of it"))!.id as number;
    const added = itemOf(items, "fact_added", (i) => i.target.fact_id === fact)!.id as number;
    const twice = await Promise.all([call({ action: "keep", ids: [conflict] }), call({ action: "keep", ids: [conflict] })]);
    expect(twice.map((t) => t.body.results[0].outcome as string).sort()).toEqual([expect.stringContaining("already"), "answered"]);
    await call({ action: "undo", ids: [added] });
    // One transaction wrote both rows: a stop in between leaves neither.
    const same = async (sql: string, id: number) => (await e.query<{ same: boolean }>(sql, [id])).rows[0]!.same;
    expect(await same(`SELECT li.xmin = c.xmin AS same FROM learned_items li JOIN synth_contradictions c ON c.id::text = li.target_key WHERE li.id = $1`, conflict)).toBe(true);
    expect(await same(`SELECT li.xmin = f.xmin AS same FROM learned_items li JOIN entity_facts f ON f.id::text = li.target_key WHERE li.id = $1`, added)).toBe(true);
  });

  it("keep all says how many are left when there are more than it keeps in one call", async () => {
    const e = storage.engine();
    await call({ action: "keep", all: true });
    await e.query(`WITH f AS (INSERT INTO entity_facts (entity_slug, source_id, fact, written_by, written_at)
        SELECT 'people/many-example', 'default', 'Fact number ' || n, 'test-bulk', now() FROM generate_series(1, 120) n RETURNING id)
      INSERT INTO learned_items (source_id, kind, target_key, subject_slug, happened_at, shown_at) SELECT 'default', 'fact_added', id::text, 'people/many-example', now(), now() FROM f`);
    const first = (await call({ action: "keep", all: true })).body;
    expect([first.results.length, first.remaining]).toEqual([100, 20]);
    const second = (await call({ action: "keep", all: true })).body;
    expect([second.results.length, second.remaining]).toEqual([20, undefined]);
  });

  it("the look for duplicates goes on where it stopped, and comes back to a contact that changed", async () => {
    const e = storage.engine();
    const people = (from: number, to: number, mail: string, age: string) => e.query(
      `INSERT INTO pages (slug, type, title, markdown_body, compiled_truth, content_hash, source_id, created_at, updated_at)
       SELECT 'people/crowd-' || lpad(n::text, 3, '0'), 'person', 'Crowd Example', 'x', jsonb_build_object('email', ${mail}), md5(n::text), 'default', now() - $3::interval, now() - $3::interval + n * interval '1 second'
         FROM generate_series($1::int, $2::int) n`, [from, to, age]);
    const pairs = async () => ((await call({ limit: 100, kinds: ["duplicate_to_confirm"] })).body.items as Array<Record<string, any>>).map((i) => (i.target.members as string[]).join("+")).filter((m) => m.includes("crowd"));
    // Two that share an address, behind more contacts than one read takes.
    await people(1, 250, "'crowd' || n || '@example.com'", "1 day");
    await people(251, 252, "'twin@example.com'", "1 day");
    await pairs(); await pairs();
    expect(await pairs()).toEqual(["people/crowd-251+people/crowd-252"]);
    // Nothing changed since, so nothing is looked at again.
    await e.query(`DELETE FROM learned_items WHERE kind = 'duplicate_to_confirm' AND detail::text LIKE '%crowd%'`);
    expect(await pairs()).toEqual([]);
    // A contact from long ago that now gets a new one's address, by any edit.
    await people(300, 300, "'old@example.com'", "90 days");
    await putPage(storage, { slug: "people/crowd-300", type: "person", title: "Crowd Example", compiled_truth: { email: "crowd7@example.com" }, markdown_body: "x", written_by: "test" });
    expect(await pairs()).toEqual(["people/crowd-007+people/crowd-300"]);
  });

  it("a contact that shares a number with very many others is still compared by what few share", async () => {
    const add = (from: number, to: number, slug: string, mail: string) => storage.engine().query(
      `INSERT INTO pages (slug, type, title, markdown_body, compiled_truth, content_hash, source_id)
       SELECT ${slug}, 'person', 'Desk Example', 'x', jsonb_build_object('phone', '+49 30 5550001', 'email', ${mail}), md5(n::text), 'default' FROM generate_series($1::int, $2::int) n`, [from, to]);
    await add(1, 40, "'people/desk-' || lpad(n::text, 2, '0')", "'desk' || n || '@example.com'");
    await add(98, 99, "'people/desk-' || n", "'late@example.com'");
    const scan = await scanEntityNeighborhood(storage.engine(), "default", ["people/desk-99"], 20);
    expect(scan.pages.length).toBeLessThanOrEqual(20);
    expect(findDuplicateGroups(scan, []).groups.map((g) => g.members)).toEqual([["people/desk-98", "people/desk-99"]]);
  });

  it("a source-bound owner credential never sees a finding with no source; the operator does", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO synth_contradictions (pair_key, a_kind, a_ref, a_text, b_kind, b_ref, b_text, prompt_version, model_id)
      VALUES ('pk-legacy', 'page', 'notes/a', 'legacy claim a', 'page', 'notes/b', 'legacy claim b', 'v1', 'm')`);
    await e.query(`INSERT INTO members (id) VALUES ('boss') ON CONFLICT DO NOTHING`);
    await e.query(`INSERT INTO config (key, value) VALUES ('access.owner_member', 'boss') ON CONFLICT (key) DO UPDATE SET value = 'boss'`);
    try {
      const owner: AuthInfo = { token: "t2", clientId: "owner-pat", memberId: "boss", scopes: ["read", "write"], sourceId: "default", allowedSources: ["default"], isPublic: false };
      const seen = (await call({ limit: 100, kinds: ["conflict_found"] }, owner)).body.items as Array<Record<string, any>>;
      expect(seen.some((i) => String(i.summary).includes("legacy claim"))).toBe(false);
      const all = (await call({ limit: 100, kinds: ["conflict_found"] })).body.items as Array<Record<string, any>>;
      expect(all.some((i) => String(i.summary).includes("legacy claim"))).toBe(true);
    } finally {
      await e.query(`DELETE FROM config WHERE key = 'access.owner_member'`);
      await e.query(`DELETE FROM members WHERE id = 'boss'`);
    }
  });

  it("is refused for a credential that is not the brain owner, and validates its arguments", async () => {
    const agent: AuthInfo = { token: "t", clientId: "c", scopes: ["read", "write"], sourceId: "default", allowedSources: ["default"], isPublic: false };
    const refused = await call({}, agent);
    expect(refused.r.isError).toBe(true);
    expect(refused.body.error).toBe("permission_denied");
    expect((await call({ action: "undo", ids: [] })).body.error).toBe("invalid_params");
    expect((await call({ since: "yesterday-ish" })).body.error).toBe("invalid_params");
    expect((await call({ action: "keep", ids: [1], dry_run: true })).body.error).toBe("invalid_params");
  });
});
