/**
 * Cycle phase edge-contradictions: a review list of live relationships of one page that cannot both hold.
 *
 * Value: protects=the owner sees "works at two companies" style conflicts without the phase ever touching an
 * edge, each pair is paid for once per evidence, and the phase is off and capped by default; fails_when=a judged
 * pair is judged again, an edge is changed or removed, a malformed answer is recorded, or the phase calls the
 * model while switched off or past its day cap.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { Storage } from "../src/core/storage.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { putPage, renamePage } from "../src/core/pages.ts";
import { logSpend } from "../src/core/budget.ts";
import type { LlmFn } from "../src/core/llm/haiku.ts";
import {
  dismissEdgeContradiction,
  EDGE_CONTRADICTIONS_ROLE,
  EDGE_SCAN,
  edgeContradictionsDailyCapUsd,
  edgeContradictionsEnabled,
  listEdgeContradictions,
  parseEdgeJudge,
  runEdgeContradictionsPhase,
} from "../src/core/synthesis/edge-contradictions.ts";
import { SYNTHESIS_PHASES } from "../src/core/cycle/index.ts";

setDefaultTimeout(120000);

let storage: Storage;
let calls = 0;
const judge = (text: string): LlmFn => async () => {
  calls++;
  return { text, modelId: "fake-haiku", usage: { inputTokens: 300, outputTokens: 40 } };
};
const CONFLICT = JSON.stringify({ pairs: [{ a: 1, b: 2, conflict: true, confidence: 0.9 }] });

async function link(source: string, target: string, type: string, context = "", sourceId = "default"): Promise<void> {
  await storage.engine().query(
    `INSERT INTO links (source_slug, target_slug, type, source_id, context) VALUES ($1, $2, $3, $4, $5)`, [source, target, type, sourceId, context]);
}
const linkCount = async () => (await storage.engine().query<{ n: number }>(`SELECT count(*)::int AS n FROM links`)).rows[0]!.n;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(name, () => {
  let db: Awaited<ReturnType<typeof open>>;

  beforeEach(async () => {
    db = await open();
    storage = db.storage;
    calls = 0;
    for (const slug of ["people/ann", "companies/acme", "companies/beta", "people/bo", "companies/gamma"]) {
      await putPage(storage, { slug, title: slug, markdown_body: `${slug} page`, source_id: "default" });
    }
    await link("people/ann", "companies/acme", "works_at", "Ann joined Acme as CTO");
    await link("people/ann", "companies/beta", "works_at", "Ann works at Beta");
    // One relationship only: never a candidate.
    await link("people/bo", "companies/gamma", "works_at");
  });

  afterEach(async () => {
    await db.close();
  });

  describe("edge-contradictions", () => {
    it("is off by default, capped by default, and a self-gated synthesis phase", () => {
      expect(edgeContradictionsEnabled({})).toBe(false);
      expect(edgeContradictionsDailyCapUsd({})).toBe(0.25);
      expect(SYNTHESIS_PHASES).toContain("edge-contradictions");
    });

    it("does nothing while switched off", async () => {
      const r = await runEdgeContradictionsPhase(storage.engine(), { env: {} });
      expect(r.ran).toBe(false);
      expect(r.reason).toContain("disabled");
    });

    it("records a conflict for review, leaves every edge, and does not judge the same evidence twice", async () => {
      const before = await linkCount();
      const r = await runEdgeContradictionsPhase(storage.engine(), { llmFn: judge(CONFLICT), env: {} });
      expect(r).toMatchObject({ subjects: 1, judged: 1, conflicts: 1, compatible: 0 });
      expect(await linkCount()).toBe(before);
      const open = await listEdgeContradictions(storage.engine());
      expect(open.map((o) => [o.subject_slug, o.link_type, o.a_slug, o.b_slug])).toEqual([["people/ann", "works_at", "companies/acme", "companies/beta"]]);

      // One of the two links ended: the pair leaves the list by itself, and comes back only if the link does.
      await storage.engine().query(`UPDATE links SET valid_until = CURRENT_DATE WHERE target_slug = 'companies/beta'`);
      expect(await listEdgeContradictions(storage.engine())).toEqual([]);
      await storage.engine().query(`UPDATE links SET valid_until = NULL WHERE target_slug = 'companies/beta'`);

      const again = await runEdgeContradictionsPhase(storage.engine(), { llmFn: judge(CONFLICT), env: {} });
      expect(again.skippedKnown).toBe(1);
      expect(calls).toBe(1);

      // Changed evidence is a new question.
      await storage.engine().query(`UPDATE links SET context = 'Ann left Beta in May' WHERE target_slug = 'companies/beta'`);
      await runEdgeContradictionsPhase(storage.engine(), { llmFn: judge(JSON.stringify({ pairs: [{ a: 1, b: 2, conflict: false, confidence: 0.8 }] })), env: {} });
      expect(calls).toBe(2);

      // ... and its answer replaces the older one, which is no longer open.
      expect(await listEdgeContradictions(storage.engine())).toEqual([]);
      expect(await dismissEdgeContradiction(storage.engine(), open[0]!.id)).toBe(false);
    });

    it("follows a renamed page: the open conflict stays, a dismissed one stays dismissed, nothing is judged again", async () => {
      const e = storage.engine();
      const run = () => runEdgeContradictionsPhase(e, { llmFn: judge(CONFLICT), env: {} });
      await run();
      for (const [from, to] of [["people/ann", "people/ann-lee"], ["companies/acme", "companies/zeta"], ["companies/zeta", "companies/zeta-corp"]]) {
        expect((await renamePage(storage, from!, to!)).renamed).toBe(true);
      }
      const open = await listEdgeContradictions(e);
      expect(open.map((o) => [o.subject_slug, o.a_slug, o.b_slug])).toEqual([["people/ann-lee", "companies/beta", "companies/zeta-corp"]]);
      expect(await run()).toMatchObject({ judged: 0, skippedKnown: 1 });
      expect(await dismissEdgeContradiction(e, open[0]!.id)).toBe(true);
      expect((await renamePage(storage, "people/ann-lee", "people/ann")).renamed).toBe(true);
      expect(await run()).toMatchObject({ judged: 0, skippedKnown: 1 });
      expect(await listEdgeContradictions(e)).toEqual([]);
      expect(calls).toBe(1);
    });

    // U+1D7D8 sorts before U+FF10 by UTF-16 units and after it in the scan's byte order.
    it("goes on from its cursor in the scan's own order, and never moves back the place another run saved", async () => {
      const e = storage.engine();
      const wide = "companies/\uFF10x";
      const astral = "companies/\u{1D7D8}x";
      for (const slug of ["people/\uFF10", "people/\u{1D7D8}", wide, astral]) {
        await e.query(`INSERT INTO pages (slug, type, title, markdown_body, content_hash, source_id) VALUES ($1, 'note', $1, 'x', 'h', 'default')`, [slug]);
      }
      for (const who of ["people/\uFF10", "people/\u{1D7D8}"]) {
        await link(who, wide, "works_at");
        await link(who, astral, "works_at");
      }
      expect(await runEdgeContradictionsPhase(e, { llmFn: judge(CONFLICT), env: {} })).toMatchObject({ judged: 3, conflicts: 3 });
      const cursor = async () => JSON.parse((await e.query<{ value: string }>(`SELECT value FROM config WHERE key = 'edge_contradictions.cursor'`)).rows[0]!.value)[1];
      const place = (slug: string) => e.query(`UPDATE config SET value = $1 WHERE key = 'edge_contradictions.cursor'`, [JSON.stringify(["default", slug, "works_at"])]);
      expect(await cursor()).toBe("people/\u{1D7D8}");
      // Wrapped around, the run ends once it is back past the subject it started after.
      await place("people/\uFF10");
      expect((await runEdgeContradictionsPhase(e, { llmFn: judge(CONFLICT), env: {} })).skippedKnown).toBe(3);
      expect(await cursor()).toBe("people/\uFF10");

      await e.query(`DELETE FROM edge_contradiction_proposals`);
      const engine = new Proxy(e, { get: (t, k) => k !== "query" ? Reflect.get(t, k) : async (sql: string, params?: unknown[]) => {
        const r = await t.query(sql, params);
        // Another run saves its place right after this one read it.
        if (sql.startsWith("SELECT value FROM config") && params?.[0] === "edge_contradictions.cursor") await place("people/ann");
        return r;
      } });
      await runEdgeContradictionsPhase(engine, { llmFn: judge(CONFLICT), env: {} });
      expect(await cursor()).toBe("people/ann");
    });

    it("fences the relationships and their contexts as data", async () => {
      let seen = { system: "", user: "" };
      const capture: LlmFn = async (input) => { seen = { system: input.system, user: input.user }; return judge(CONFLICT)(input); };
      await runEdgeContradictionsPhase(storage.engine(), { llmFn: capture, env: {} });
      expect(seen.system).toContain("<data>");
      expect(seen.user.startsWith("<data>")).toBe(true);
      expect(seen.user).toContain("Ann joined Acme as CTO");
    });

    it("records a malformed answer as a failed attempt, asks again, and stops paying after three", async () => {
      const r = await runEdgeContradictionsPhase(storage.engine(), { llmFn: judge("I think they conflict."), env: {} });
      expect(r.errors.length).toBe(1);
      expect(await listEdgeContradictions(storage.engine())).toEqual([]);
      for (let i = 0; i < 3; i++) await runEdgeContradictionsPhase(storage.engine(), { llmFn: judge("still prose"), env: {} });
      expect(calls).toBe(3);
      // A later valid answer on new evidence is still asked and recorded.
      await storage.engine().query(`UPDATE links SET context = 'Ann left Beta' WHERE target_slug = 'companies/beta'`);
      await runEdgeContradictionsPhase(storage.engine(), { llmFn: judge(CONFLICT), env: {} });
      expect(calls).toBe(4);
      expect((await listEdgeContradictions(storage.engine())).length).toBe(1);
      expect(parseEdgeJudge(JSON.stringify({ pairs: [{ a: 1, b: 3, conflict: true }] }), 2)).toBeNull();
    });

    it("a pair a valid answer leaves out counts as a failed attempt too", async () => {
      await putPage(storage, { slug: "companies/delta", title: "companies/delta", markdown_body: "d", source_id: "default" });
      await link("people/ann", "companies/delta", "works_at");
      // Three relationships, three pairs; the answer judges only one of them.
      for (let i = 0; i < 4; i++) await runEdgeContradictionsPhase(storage.engine(), { llmFn: judge(CONFLICT), env: {} });
      expect(calls).toBe(3);
    });

    it("a failed model call is not a failed attempt: the pair is asked again until an answer comes", async () => {
      const down: LlmFn = async () => { calls++; throw new Error("upstream 503"); };
      for (let i = 0; i < 4; i++) await runEdgeContradictionsPhase(storage.engine(), { llmFn: down, env: {} });
      expect(calls).toBe(4);
      await runEdgeContradictionsPhase(storage.engine(), { llmFn: judge(CONFLICT), env: {} });
      expect(calls).toBe(5);
      expect((await listEdgeContradictions(storage.engine())).length).toBe(1);
    });

    it("each run continues where the last one stopped, so no subject is out of reach", async () => {
      const saved = { ...EDGE_SCAN };
      try {
        Object.assign(EDGE_SCAN, { batch: 2, maxScanned: 2 });
        for (let i = 0; i < 5; i++) {
          const slug = `people/p${i}`;
          await putPage(storage, { slug, title: slug, markdown_body: `${slug} page`, source_id: "default" });
          await link(slug, "companies/acme", "works_at");
          await link(slug, "companies/beta", "works_at");
        }
        // Six subjects, two read a run: three runs judge them all, and a fourth finds nothing new.
        for (let i = 0; i < 4; i++) await runEdgeContradictionsPhase(storage.engine(), { llmFn: judge(CONFLICT), env: {} });
        expect(calls).toBe(6);
        expect((await listEdgeContradictions(storage.engine())).map((o) => o.subject_slug).sort())
          .toEqual(["people/ann", "people/p0", "people/p1", "people/p2", "people/p3", "people/p4"]);
      } finally {
        Object.assign(EDGE_SCAN, saved);
      }
    });

    it("judges a later subject once the first ones are all judged", async () => {
      for (let i = 0; i < 20; i++) {
        const slug = `people/p${String(i).padStart(2, "0")}`;
        await putPage(storage, { slug, title: slug, markdown_body: `${slug} page`, source_id: "default" });
        await link(slug, "companies/acme", "works_at");
        await link(slug, "companies/beta", "works_at");
      }
      await runEdgeContradictionsPhase(storage.engine(), { llmFn: judge(CONFLICT), env: {} });
      expect(calls).toBe(20);
      const r = await runEdgeContradictionsPhase(storage.engine(), { llmFn: judge(CONFLICT), env: {} });
      expect(calls).toBe(21);
      expect(r.judged).toBe(1);
    });

    it("leaves out quarantined pages, member sources, and relationships recorded in different sources", async () => {
      const e = storage.engine();
      await e.query(`INSERT INTO documents (id, source_path, source_id, frontmatter) VALUES ('beta-held', 'page://companies/beta', 'default', '{"quarantine": {"reason": "x"}}'::jsonb)`);
      for (const slug of ["people/cy", "people/dee", "companies/delta"]) await putPage(storage, { slug, title: slug, markdown_body: `${slug} page`, source_id: "default" });
      await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('work', 'other', 'work/'), ('m-alice-mail', 'other', 'm-alice-mail/')`);
      await e.query(`INSERT INTO members (id) VALUES ('alice')`);
      await e.query(`INSERT INTO member_sources (source_id, member_id, kind) VALUES ('m-alice-mail', 'alice', 'mailbox')`);
      // Recorded in two different sources: not one source's competing pair.
      await link("people/cy", "companies/acme", "works_at");
      await link("people/cy", "companies/delta", "works_at", "", "work");
      // Both from a member's mailbox: never read for the owner's list.
      await link("people/dee", "companies/acme", "works_at", "", "m-alice-mail");
      await link("people/dee", "companies/delta", "works_at", "", "m-alice-mail");
      const r = await runEdgeContradictionsPhase(e, { llmFn: judge(CONFLICT), env: {} });
      expect(calls).toBe(0);
      expect(r.subjects).toBe(0);
    });

    it("the list drops a pair the phase would no longer read: a deleted, held or opted-out page, or links left in two sources", async () => {
      // Value: protects=the owner is never asked about a pair whose page or link is gone; fails_when=the list and the
      // phase disagree on which links are live; why_new=only an ended link was covered; seam=none
      const e = storage.engine();
      await runEdgeContradictionsPhase(e, { llmFn: judge(CONFLICT), env: {} });
      const open = async () => (await listEdgeContradictions(e)).length;
      expect(await open()).toBe(1);
      for (const [gone, back] of [
        [`UPDATE pages SET deleted_at = now() WHERE slug = 'companies/beta'`, `UPDATE pages SET deleted_at = NULL WHERE slug = 'companies/beta'`],
        [`UPDATE pages SET deleted_at = now() WHERE slug = 'people/ann'`, `UPDATE pages SET deleted_at = NULL WHERE slug = 'people/ann'`],
        [`INSERT INTO documents (id, source_path, source_id, frontmatter) VALUES ('beta-held', 'page://companies/beta', 'default', '{"quarantine": {"reason": "x"}}'::jsonb)`, `DELETE FROM documents WHERE id = 'beta-held'`],
        [`UPDATE pages SET markdown_body = E'---\nfacts_extraction: false\n---\nBeta' WHERE slug = 'companies/beta'`, `UPDATE pages SET markdown_body = 'Beta' WHERE slug = 'companies/beta'`],
      ] as const) {
        await e.query(gone);
        expect([gone, await open()]).toEqual([gone, 0]);
        await e.query(back);
        expect([back, await open()]).toEqual([back, 1]);
      }
      await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('work', 'other', 'work/')`);
      await e.query(`UPDATE links SET source_id = 'work' WHERE target_slug = 'companies/beta'`);
      expect(await open()).toBe(0);
    });

    it("makes no call once the day's spend reached its cap", async () => {
      await logSpend(storage.engine(), { operation: "edge", costUsd: 0.25, role: EDGE_CONTRADICTIONS_ROLE, outcome: "ok" });
      const r = await runEdgeContradictionsPhase(storage.engine(), { llmFn: judge(CONFLICT), env: {} });
      expect(calls).toBe(0);
      expect(r.budgetExhausted).toBe(true);
    });
  });
});
