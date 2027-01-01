/**
 * The Predictions page (core/synthesis/predictions.ts, http/predictions.ts).
 * Value: protects=the owner seeing and answering the predictions, and money being spent only after a shown maximum;
 * fails_when=a prediction somebody else holds is listed, counted or answered, a pile without deadlines is put in front
 * of the person, an answer is lost or lands on a changed sentence, or paging skips or repeats one.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import type { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { registerSource } from "../src/core/sources.ts";
import { conflictsToReview } from "../src/core/conflict-review.ts";
import { putPage } from "../src/core/pages.ts";
import { addMember } from "../src/core/members.ts";
import { addDays } from"../src/core/daemons/cron.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import { parseTakesFence } from "../src/core/synthesis/takes-fence.ts";
import { syncTakesForPage } from "../src/core/synthesis/takes-canon.ts";
import { takeRevisionSql } from "../src/core/synthesis/takes-owner.ts";
import { tryAcquireDbLock } from "../src/core/db-lock.ts";

setDefaultTimeout(120_000);

const OPS = { actor: "ops", via: "cli" } as const;
const TODAY = new Date().toISOString().slice(0, 10);
type Item = { id: number; revision: string; claim: string; holder: string | null; until: string | null; quality: string | null; by: string | null; check: { verdict: string } | null; page: string | null; title: string | null };
type Row = { name: string; known: number; right: number; few: boolean };
type Summary = { counts: Record<string, number>; record: { all: { known: number; right: number; by_person: number }; domains: Row[]; holders: Row[]; sources: Row[] }; statements: string[]; statements_source: string | null; paid: boolean };

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`predictions page (${name})`, () => {
  let db: { storage: Storage; close: () => Promise<void> };
  let e: Engine;
  let n = 0;

  /** A prediction Memrain found in a document of `source`. */
  const proposal = async (source: string, o: { claim?: string; until?: string | null; holder?: string; domain?: string; quality?: string; verdict?: string; status?: string; kind?: string } = {}): Promise<number> => {
    const doc = `doc-${++n}`;
    await e.query("INSERT INTO documents (id, source_path, source_id, title) VALUES ($1, $2, $3, $4)", [doc, `/${source}/${doc}.md`, source, `Note ${doc}`]);
    const r = await e.query<{ id: number }>(
      `INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, kind, holder, weight, domain, status, model_id, since_date, until_date, resolved_at, resolved_quality, resolved_outcome, resolved_by)
       VALUES ($1, $2, 'h', 'v', $3, $4, $5, 0.7, $6, $7, 'm', '2025-01-01', $8, CASE WHEN $9::text IS NOT NULL THEN now() END, $9,
               CASE $9 WHEN 'correct' THEN true WHEN 'incorrect' THEN false END, CASE WHEN $9::text IS NOT NULL THEN 'operator' END) RETURNING id`,
      [`k${n}`, doc, o.claim ?? `Claim ${n}`, o.kind ?? "prediction", o.holder ?? "world", o.domain ?? null, o.status ?? "queued", o.until ?? null, o.quality ?? null]);
    const id = Number(r.rows[0]!.id);
    if (o.verdict) await e.query(
      `INSERT INTO synth_take_grades (take_id, prompt_version, evidence_signature, verdict, confidence, reasoning, model_id) VALUES ($1, 'v1-nova', 'x', $2, 0.9, 'r', 'm')`, [id, o.verdict]);
    return id;
  };
  const table = (claim: string, until: string, holder = "brain") => `# Bets\n\n<!--- memrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n| --- | --- | --- | --- | --- | --- | --- |\n| 1 | ${claim} | bet | ${holder} | 0.8 | 2025-01-01 → ${until} | talk |\n<!--- memrain:takes:end -->\n`;
  const pageTake = async (source: string, slug: string, claim: string, until: string, writer = "operator"): Promise<number> => {
    await putPage(db.storage, { slug, markdown_body: table(claim, until), title: `Page ${slug}`, source_id: source, written_by: "page_put", written_by_principal: writer });
    await syncTakesForPage(db.storage, slug);
    return Number((await e.query<{ id: number }>("SELECT id FROM synth_takes WHERE source_ref = $1 AND row_num = 1", [slug])).rows[0]!.id);
  };
  const call = async (path: string, body?: unknown, allowed = true) => {
    const r = new Request(`https://brain.example.test/admin/api/predictions${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
    const res = await handleAdminApi(r, new URL(r.url), { storage: db.storage, requireAdmin: () => allowed });
    return { status: res!.status, body: await res!.json() as Record<string, unknown> };
  };
  const list = async (state: string, q = ""): Promise<Item[]> => {
    const out: Item[] = [];
    let cursor: string | null = null;
    do {
      const r = await call(`?state=${state}${q && `&q=${encodeURIComponent(q)}`}${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`);
      expect(r.status).toBe(200);
      out.push(...r.body.items as Item[]);
      cursor = r.body.next_cursor as string | null;
    } while (cursor !== null && out.length < 2000);
    return out;
  };
  const ids = async (state: string, q = "") => (await list(state, q)).map((i) => i.id);
  const summary = async () => (await call("/summary")).body as unknown as Summary;
  const stored = async (id: number) => (await e.query<{ resolved_quality: string | null; resolved_by: string | null }>("SELECT resolved_quality, resolved_by FROM synth_takes WHERE id = $1", [id])).rows[0]!;

  const revision = async (id: number) => (await e.query<{ r: string }>(`SELECT ${takeRevisionSql("t")} AS r FROM synth_takes t WHERE t.id = $1`, [id])).rows[0]!.r;
  /** What the nightly review said about the results of `source` as they are now. */
  const reviewed = async (source: string) => {
    const now = (await e.query<{ ids: string; right: number; wrong: number; partly: number }>(
      `SELECT COALESCE(jsonb_agg(t.id), '[]')::text AS ids, count(*) FILTER (WHERE resolved_quality = 'correct')::int AS right, count(*) FILTER (WHERE resolved_quality = 'incorrect')::int AS wrong,
              count(*) FILTER (WHERE resolved_quality = 'partial')::int AS partly FROM synth_takes t JOIN documents d ON d.id = t.source_ref WHERE d.source_id = $1 AND resolved_quality IS NOT NULL`, [source])).rows[0]!;
    await e.query(
      `INSERT INTO synth_calibration_profile (source_id, model_id, total_graded, correct, incorrect, partial, graded_take_ids, pattern_statements)
       VALUES ($1, 'm', $2, $3, $4, $5, $6::text::jsonb, '["Late ones come true less often."]')`, [source, now.right + now.wrong + now.partly, now.right, now.wrong, now.partly, now.ids]);
  };

  beforeAll(async () => {
    db = await open();
    e = db.storage.engine();
    for (const id of ["person-alice", "work"]) await registerSource(e, { id, kind: "vault", pathPrefix: `/${id}` });
    await addMember(e, "alice", { personalSource: "person-alice" }, OPS);
  });
  afterEach(async () => { await e.exec("DELETE FROM synth_takes; DELETE FROM synth_calibration_profile"); });
  afterAll(async () => {
    await db.close();
  });

  it("links to the last report of outdated opinions and to nobody else's", async () => {
    const report = (slug: string, source: string) => putPage(db.storage, { slug, source_id: source, type: "drift-report", title: "Opinions that may no longer hold", markdown_body: "> r", written_by: "drift", allowAdHocType: true });
    await report("person-alice/drift-reports/2026-11-03", "person-alice");
    await report("work/drift-reports/2026-11-02", "work");
    expect((await summary() as unknown as { outdated: { slug: string } | null }).outdated?.slug).toBe("work/drift-reports/2026-11-02");
  });

  it("waits in the one list of statements that disagree, each side with its page and its day", async () => {
    await pageTake("work", "work/shop", "The shop opens in spring", "2030-06-30");
    const doc = await proposal("work", { claim: "The shop never opens" });
    const key = async (claim: string) => (await e.query<{ take_key: string }>("SELECT take_key FROM synth_takes WHERE claim_text = $1", [claim])).rows[0]!.take_key;
    await e.query(
      `INSERT INTO synth_contradictions (pair_key, a_ref, a_kind, a_text, b_ref, b_kind, b_text, severity, axis, confidence, resolution_kind, source_id, model_id, prompt_version)
       VALUES ('tp', $1, 'take', 'The shop opens in spring', $2, 'take', 'The shop never opens', 'high', 'opening', 0.9, 'manual_review', 'work', 'm', 'v')`,
      [await key("The shop opens in spring"), await key("The shop never opens")]);
    const of = (source: string) => conflictsToReview(e, { held: { only: [source] }, owner: false }, { limit: 5 });
    expect(await of("work")).toMatchObject([{
      a: { kind: "take", about: "work/shop", page: "work/shop", from: "2025-01-01" },
      b: { kind: "take", about: null, page: null, from: "2025-01-01" },
    }]);
    await e.query("UPDATE synth_takes SET resolved_at = now(), resolved_quality = 'correct', resolved_outcome = true WHERE id = $1", [doc]);
    expect(await of("work")).toEqual([]);
  });

  it("puts first what can be answered, and a pile without deadlines only behind a number", async () => {
    const late = await proposal("work", { until: addDays(TODAY, -3), claim: "The shop opens by spring" });
    const later = await proposal("work", { until: addDays(TODAY, -1) });
    const judged = await proposal("work", { verdict: "correct" });
    const unsure = await proposal("work", { verdict: "unresolvable" });
    const open = await proposal("work", { until: addDays(TODAY, 5) });
    const none = await proposal("work");
    const known = await proposal("work", { quality: "incorrect", until: addDays(TODAY, -9) });
    await proposal("work", { status: "rejected", until: addDays(TODAY, -3) });
    await proposal("work", { kind: "fact", until: addDays(TODAY, -3) });
    expect(await ids("answer")).toEqual([late, later, judged]);
    expect(await ids("open")).toEqual([open]);
    expect(await ids("undated")).toEqual([none, unsure]);
    expect(await ids("resolved")).toEqual([known]);
    expect((await summary()).counts).toEqual({ answer: 3, open: 1, undated: 2, resolved: 1 });
    const [first, , third] = await list("answer");
    expect(first).toMatchObject({ claim: "The shop opens by spring", until: addDays(TODAY, -3), quality: null, check: null, title: expect.stringMatching(/^Note doc-/) });
    expect(third!.check).toMatchObject({ verdict: "correct" });
    expect((await list("undated")).every((i) => i.check === null)).toBe(true);
    expect(await ids("answer", "SPRING shop")).toEqual([late]);
    for (const bad of ["", "?state=all", "?state=open&cursor=1;DROP", `?state=open&q=${"x".repeat(201)}`]) expect([bad, (await call(bad)).status]).toEqual([bad, 400]);
  });

  it("answers one found in a document, and takes another answer instead", async () => {
    const id = await proposal("work", { until: addDays(TODAY, -3), claim: "It rains" });
    expect((await call("/resolve", { id, revision: (await list("answer"))[0]!.revision, quality: "correct" })).body).toEqual({ state: "resolved", quality: "correct", revision: await revision(id) });
    expect(await stored(id)).toEqual({ resolved_quality: "correct", resolved_by: "operator" });
    expect(await ids("answer")).toEqual([]);
    expect((await call("/resolve", { id, revision: await revision(id), quality: "unresolvable" })).status).toBe(200);
    expect((await list("resolved"))[0]).toMatchObject({ id, quality: "unresolvable", by: "you" });
    const now = await revision(id);
    for (const bad of [{ id, revision: now }, { id, revision: now, quality: "maybe" }, { id: "1", revision: now, quality: "correct" }, { id, quality: "correct" }]) expect((await call("/resolve", bad)).status).toBe(400);
  });

  it("answers one on a page by writing it on the page", async () => {
    const slug = "notes/bets-work";
    const id = await pageTake("work", slug, "We sign the lease", addDays(TODAY, -2));
    expect((await list("answer")).find((i) => i.id === id)).toMatchObject({ page: slug, title: `Page ${slug}` });
    expect(await call("/resolve", { id, revision: await revision(id), quality: "partial" })).toEqual({ status: 200, body: { state: "resolved", quality: "partial", revision: expect.any(String) } });
    const body = (await e.query<{ markdown_body: string }>("SELECT markdown_body FROM pages WHERE slug = $1", [slug])).rows[0]!.markdown_body;
    expect(parseTakesFence(body).takes[0]).toMatchObject({ claim: "We sign the lease", resolvedQuality: "partial" });
    const now = (await e.query<{ id: number; q: string }>("SELECT id, resolved_quality AS q FROM synth_takes WHERE source_ref = $1 AND active", [slug])).rows;
    expect(now.map((r) => r.q)).toEqual(["partial"]);
    expect((await call("/resolve", { id: Number(now[0]!.id), revision: await revision(Number(now[0]!.id)), quality: "correct" })).status).toBe(200);
    expect((await list("resolved")).map((i) => [i.quality, i.by])).toEqual([["correct", "you"]]);
  });

  it("keeps the first of two answers given to the same view, on a page and in a document", async () => {
    const found = await proposal("work", { until: addDays(TODAY, -3) });
    const onPage = await pageTake("work", "notes/bets-twice", "The roof holds", addDays(TODAY, -2));
    for (const id of [found, onPage]) {
      const seen = (await list("answer")).find((i) => i.id === id)!.revision;
      const first = await call("/resolve", { id, revision: seen, quality: "correct" });
      expect(first).toMatchObject({ status: 200, body: { revision: await revision(id) } });
      expect(await call("/resolve", { id, revision: seen, quality: "incorrect" })).toMatchObject({ status: 409, body: { error: "changed" } });
      expect((await stored(id)).resolved_quality).toBe("correct");
      // The person who sees the first answer may still change it.
      expect((await call("/resolve", { id, revision: first.body.revision, quality: "incorrect" })).status).toBe(200);
      expect((await stored(id)).resolved_quality).toBe("incorrect");
    }
  });

  it("says so when the sentence was changed meanwhile, and writes nothing", async () => {
    const id = await pageTake("work", "notes/bets-moved", "Old words", addDays(TODAY, -2));
    // The page was edited, and its predictions were not read again yet.
    await e.query("UPDATE pages SET markdown_body = replace(markdown_body, 'Old words', 'New words') WHERE slug = 'notes/bets-moved'");
    expect((await call("/resolve", { id, revision: await revision(id), quality: "correct" }))).toMatchObject({ status: 409, body: { error: "changed" } });
    const found = await proposal("work", { claim: "Then that" });
    const seen = await revision(found);
    await e.query("UPDATE synth_takes SET claim_text = 'Now this' WHERE id = $1", [found]);
    expect((await call("/resolve", { id: found, revision: seen, quality: "correct" })).status).toBe(409);
    expect([await stored(id), await stored(found)].map((s) => s.resolved_quality)).toEqual([null, null]);
  });

  it("leaves out what somebody else holds, also when the owner reads it, and asks for the admin's sign-in", async () => {
    const late = { until: addDays(TODAY, -3), domain: "market" };
    const hers = await proposal("person-alice", { ...late, claim: "Hers" });
    await proposal("person-alice", { ...late, quality: "correct" });
    const mine = await proposal("work", late);
    await e.query(`INSERT INTO config (key, value) VALUES ('access.owner_reads_members', '1') ON CONFLICT (key) DO UPDATE SET value = '1'`);
    expect(await ids("answer")).toEqual([mine]);
    expect((await call("/resolve", { id: hers, revision: await revision(hers), quality: "correct" })).status).toBe(404);
    expect((await stored(hers)).resolved_quality).toBeNull();
    const s = await summary();
    expect([s.counts.answer, s.counts.resolved, s.record.all.known]).toEqual([1, 0, 0]);
    await e.query(`DELETE FROM config WHERE key = 'access.owner_reads_members'`);
    expect((await call("?state=answer", undefined, false)).status).toBe(401);
  });

  it("pages hundreds, equal days included, in two reads per page", async () => {
    await e.query("INSERT INTO documents (id, source_path, source_id) VALUES ('many', '/work/many.md', 'work')");
    await e.query(
      `INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, kind, holder, weight, status, model_id, until_date)
       SELECT 'm' || i, 'many', 'h', 'v', 'claim ' || i, 'prediction', 'world', 0.5, 'queued', 'm', CASE WHEN i <= 130 THEN '2025-03-01' END FROM generate_series(1, 260) i`);
    const late = await ids("answer");
    const undated = await ids("undated");
    expect([late.length, new Set(late).size, undated.length, new Set(undated).size]).toEqual([130, 130, 130, 130]);
    expect((await call("?state=answer")).body.items).toHaveLength(50);
  });

  it("gives the record per topic, person and source, and marks the ones with too few results", async () => {
    for (let i = 0; i < 11; i++) await proposal("work", { quality: i < 8 ? "correct" : i < 10 ? "incorrect" : "partial", domain: "market", holder: "people/mira" });
    await proposal("work", { verdict: "incorrect", domain: "hiring" });
    await proposal("work", { quality: "unresolvable", domain: "hiring" });
    const { record } = await summary();
    expect(record.all).toMatchObject({ known: 12, right: 8, by_person: 11 });
    expect(record.domains).toEqual([expect.objectContaining({ name: "market", known: 11, right: 8, few: false }), expect.objectContaining({ name: "hiring", known: 1, right: 0, few: true })]);
    expect(record.holders.map((h) => [h.name, h.known])).toEqual([["people/mira", 11], ["world", 1]]);
    expect(record.sources.map((s) => [s.name, s.known])).toEqual([["work", 12]]);
  });

  it("shows what the nightly review said only while its results stand, and says of which source", async () => {
    const known: number[] = [];
    for (let i = 0; i < 6; i++) known.push(await proposal("work", { quality: i < 4 ? "correct" : "incorrect" }));
    await reviewed("work");
    const said = async () => { const s = await summary(); return [s.statements.length, s.statements_source]; };
    expect(await said()).toEqual([1, null]);
    await proposal("default", { quality: "correct" });
    expect(await said()).toEqual([1, "work"]);
    await e.query("UPDATE synth_takes SET resolved_quality = 'incorrect', resolved_outcome = false WHERE id = $1", [known[0]]);
    expect(await said()).toEqual([0, null]);
  });

  it("finds deadlines in the sentences only after a preview", async () => {
    const mine = await proposal("work", { claim: "The bridge opens by June 2031" });
    await proposal("work", { claim: "The bridge opens one day" });
    const shown = (await call("/dates", {})).body;
    expect(shown).toEqual({ found: 1, examples: [{ claim: "The bridge opens by June 2031", until: "2031-06-30" }], plan: expect.any(String) });
    expect(await ids("open")).toEqual([]);
    // Another one that names a date arrives between the look and the yes: nothing is saved until the person saw that one too.
    const late = await proposal("work", { claim: "The ferry stops by June 2032" });
    expect(await call("/dates", { plan: shown.plan })).toMatchObject({ status: 409, body: { error: "changed" } });
    expect(await ids("open")).toEqual([]);
    await e.query("DELETE FROM synth_takes WHERE id = $1", [late]);
    expect((await call("/dates", { plan: 1 })).status).toBe(400);
    expect((await call("/dates", { plan: shown.plan })).body).toMatchObject({ found: 1, saved: 1 });
    expect(await ids("open")).toEqual([mine]);
    expect((await call("/dates", {})).body).toEqual({ found: 0, examples: [], plan: expect.any(String) });
  });

  it("shows the price of judging again before anything runs", async () => {
    await proposal("work", { verdict: "correct" });
    await e.query("UPDATE synth_takes SET generated_at = now() - interval '400 days'");
    const plan = (await call("/judge-again", {})).body as { takes: number; max_usd: number };
    expect(plan.takes).toBe(1);
    expect(plan.max_usd).toBeGreaterThan(0);
    // It costs more by now than what the person agreed to: nothing starts, and the new price is shown.
    expect(await call("/judge-again", { max_usd: plan.max_usd / 2 })).toMatchObject({ status: 409, body: { error: "price_changed", max_usd: plan.max_usd } });
    for (const bad of [0, -1, "5", null]) expect((await call("/judge-again", { max_usd: bad })).status).toBe(400);
    // Another server is at it: this one says so instead of "started".
    const held = await tryAcquireDbLock(e, "takes-judge-again", 5);
    expect(held).not.toBeNull();
    try { expect(await call("/judge-again", { max_usd: plan.max_usd })).toMatchObject({ status: 409, body: { error: "busy" } }); } finally { await held!.release(); }
  });
});
