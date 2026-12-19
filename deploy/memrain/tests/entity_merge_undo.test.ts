/**
 * Merge records and undo (migration 236): a merge writes a record of every
 * row it changed, dropped or added; `undoMergeRecord` puts the two pages back
 * exactly (rows per slug, the dropped collision rows, the folded page live)
 * and refuses, changing nothing, when a later write changed a row the merge
 * moved, when it was undone already, or while a later merge of the same
 * pages is in place.
 * Value: protects=reversible duplicate merges; fails_when=a merge leaves no record, undo loses or duplicates a row,
 * leaves the folded page deleted, or overwrites a later edit; why_new=new undo path; seam=none
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mergePage, undoMergeRecord } from "../src/core/entity-merge.ts";
import { diffSnapshots } from "../src/core/entity-merge-record.ts";
import { putPage } from "../src/core/pages.ts";
import { addLink } from "../src/core/links.ts";
import { addFact } from "../src/core/facts.ts";
import { addTimelineEvent } from "../src/core/timeline.ts";
import { addTag } from "../src/core/tags.ts";
import { setPageAliases } from "../src/core/page-aliases.ts";
import { resolveSlugWithAlias } from "../src/core/slug-aliases.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import type { Storage } from "../src/core/storage.ts";

setDefaultTimeout(60_000);

const TABLES: Array<[string, string]> = [
  ["entity_facts", "entity_slug IN ($1, $2, $3) OR source_markdown_slug IN ($1, $2, $3)"],
  ["links", "source_slug IN ($1, $2, $3) OR target_slug IN ($1, $2, $3)"],
  ["timeline_events", "slug IN ($1, $2, $3)"],
  ["tags", "slug IN ($1, $2, $3)"],
  ["page_aliases", "slug IN ($1, $2, $3)"],
  ["fact_withdrawals", "entity_slug IN ($1, $2, $3)"],
  ["slug_aliases", "alias_slug IN ($1, $2, $3) OR canonical_slug IN ($1, $2, $3)"],
];

/** Every row of both pages, whole (vectors aside), sorted: the state an undo must give back. */
async function state(storage: Storage, ...slugs: string[]): Promise<Record<string, string[]>> {
  const [a, b, c] = [slugs[0]!, slugs[1]!, slugs[2] ?? slugs[1]!];
  const out: Record<string, string[]> = {};
  for (const [table, where] of TABLES) {
    const r = await storage.engine().query<{ row: Record<string, unknown> }>(
      `SELECT to_jsonb(t) - 'embedding' AS row FROM ${table} t WHERE ${where}`, [a, b, c],
    );
    out[table] = r.rows.map((x) => JSON.stringify(x.row)).sort();
  }
  const pages = await storage.engine().query<{ slug: string; live: boolean }>(
    `SELECT slug, deleted_at IS NULL AS live FROM pages WHERE slug IN ($1, $2, $3) ORDER BY slug`, [a, b, c],
  );
  out.pages = pages.rows.map((p) => `${p.slug}:${p.live}`);
  return out;
}

const count = async (storage: Storage, sql: string, params: unknown[]) =>
  (await storage.engine().query<{ n: number }>(sql, params)).rows[0]!.n;

describe("merge record diff", () => {
  it("records only the merge's own work, never a row another writer added to the kept page", () => {
    const link = (id: number, src: string, dst: string) => ({ id, source_slug: src, target_slug: dst, type: "mentions" });
    const before = {
      links: [link(1, "meetings/m", "people/a"), link(2, "meetings/m", "people/b")],
      tags: [{ slug: "people/a", tag: "vip", source_id: "default" }],
    };
    const after = {
      // Row 1 moved; row 9 appeared from a concurrent write to the kept page.
      links: [link(1, "meetings/m", "people/b"), link(2, "meetings/m", "people/b"), link(9, "notes/c", "people/b")],
      // The stub's tag moved; "new" was tagged on the kept page meanwhile.
      tags: [{ slug: "people/b", tag: "vip", source_id: "default" }, { slug: "people/b", tag: "new", source_id: "default" }],
    };
    const d = diffSnapshots(before, after, "people/a", "people/b");
    expect(d.links).toEqual({ updated: [{ id: 1, before: { target_slug: "people/a" }, after: link(1, "meetings/m", "people/b") }], deleted: [], inserted: [] });
    expect(d.tags).toEqual({
      updated: [],
      deleted: [{ slug: "people/a", tag: "vip", source_id: "default" }],
      inserted: [{ slug: "people/b", tag: "vip", source_id: "default" }],
    });
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) {
  describe(`merge record and undo (${name})`, () => {
    let db: Awaited<ReturnType<typeof open>>;
    const STUB = "people/ana-stub";
    const CANON = "people/ana-lee";
    beforeEach(async () => {
      db = await open();
      const s = db.storage;
      await putPage(s, { slug: CANON, type: "person", title: "Ana Lee", markdown_body: "canon" });
      await putPage(s, { slug: STUB, type: "person", title: "Ana Lee", markdown_body: "stub" });
      await putPage(s, { slug: "companies/acme", type: "company", title: "Acme", markdown_body: "co" });
      await putPage(s, { slug: "meetings/kickoff", type: "meeting", title: "Kickoff", markdown_body: "m" });
      await addFact(s, { entity_slug: STUB, fact: "joined Acme in 2021", confidence: 0.9 });
      await addFact(s, { entity_slug: CANON, fact: "lives in Lisbon", confidence: 0.9 });
      await addTimelineEvent(s, { slug: STUB, occurred_at: "2024-03-10", event: "changed jobs" });
      await addLink(s, { source_slug: STUB, target_slug: "companies/acme", type: "works_at" });
      // Both pages carry the same edge: the merge drops the stub's copy as a collision.
      await addLink(s, { source_slug: "meetings/kickoff", target_slug: STUB, type: "mentions" });
      await addLink(s, { source_slug: "meetings/kickoff", target_slug: CANON, type: "mentions" });
      await addTag(s, STUB, "vip");
      await addTag(s, CANON, "vip");
      await addTag(s, STUB, "lisbon");
      await setPageAliases(s.engine(), STUB, ["ana l"]);
    });
    afterEach(async () => { await db.close(); });

    it("records the merge, and undo restores every row of both pages and the folded page", async () => {
      const s = db.storage;
      const pre = await state(s, STUB, CANON);
      const r = await mergePage(s, STUB, CANON, { written_by: "test" });
      expect(r.merged).toBe(true);
      expect(typeof r.merge_id).toBe("number");
      expect(r.recorded?.links).toBeGreaterThan(0);
      expect(await count(s, `SELECT count(*)::int AS n FROM entity_facts WHERE entity_slug = $1`, [STUB])).toBe(0);
      expect(await count(s, `SELECT count(*)::int AS n FROM links WHERE target_slug = $1`, [STUB])).toBe(0);
      expect(await resolveSlugWithAlias(s, STUB)).toBe(CANON);
      expect(await state(s, STUB, CANON)).not.toEqual(pre);

      const u = await undoMergeRecord(s, r.merge_id!, { undone_by: "test" });
      expect(u.status).toBe("undone");
      expect(await state(s, STUB, CANON)).toEqual(pre);
      expect(await count(s, `SELECT count(*)::int AS n FROM entity_facts WHERE entity_slug = $1`, [STUB])).toBe(1);
      expect(await count(s, `SELECT count(*)::int AS n FROM links WHERE target_slug = $1`, [STUB])).toBe(1);
      expect(await resolveSlugWithAlias(s, STUB)).toBe(STUB);
      // A second undo changes nothing.
      const again = await undoMergeRecord(s, r.merge_id!);
      expect(again.status).toBe("refused");
      expect(await state(s, STUB, CANON)).toEqual(pre);
    });

    it("puts back a dropped duplicate fact's trust proposal and a loop's pointer to it", async () => {
      const s = db.storage;
      const e = s.engine();
      const fact = async (slug: string) => (await e.query<{ id: number }>(
        `INSERT INTO entity_facts (entity_slug, fact, source_chunk_id) VALUES ($1, 'shared claim', 'chunk-1') RETURNING id`, [slug],
      )).rows[0]!.id;
      const stubFact = await fact(STUB);
      const canonFact = await fact(CANON);
      await e.query(
        `INSERT INTO trust_proposals (action, guard, source_id, target_id, related_id, before_state) VALUES ('supersede_fact', 'conflict', 'default', $1, $2, '{}'::jsonb)`,
        [stubFact, canonFact],
      );
      await e.query(
        `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, summary, fact_id, opened_at, last_activity_at)
         VALUES ('default', 'k1', 'decision_pending', 'manual', 'mail', 'decide', $1, now(), now())`,
        [stubFact],
      );
      const deps = async () => ({
        proposals: (await e.query(`SELECT 1 FROM trust_proposals WHERE target_id = $1`, [stubFact])).rows.length,
        loop: ((id) => (id === null || id === undefined ? null : Number(id)))((await e.query<{ fact_id: number | null }>(`SELECT fact_id FROM open_loops WHERE dedup_key = 'k1'`)).rows[0]?.fact_id),
      });
      const r = await mergePage(s, STUB, CANON);
      expect(await deps()).toEqual({ proposals: 0, loop: null });
      // The loop moves on meanwhile; that alone does not block the undo.
      await e.query(`UPDATE open_loops SET summary = 'decide soon' WHERE dedup_key = 'k1'`);
      expect((await undoMergeRecord(s, r.merge_id!)).status).toBe("undone");
      expect(await deps()).toEqual({ proposals: 1, loop: Number(stubFact) });
      expect(Number((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM entity_facts WHERE id = $1`, [stubFact])).rows[0]!.n)).toBe(1);
    });

    it("puts back another page's superseded_by pointer at a dropped duplicate fact", async () => {
      const s = db.storage;
      const e = s.engine();
      const fact = async (slug: string, text: string) => (await e.query<{ id: number }>(
        `INSERT INTO entity_facts (entity_slug, fact, source_chunk_id) VALUES ($1, $2, 'chunk-1') RETURNING id`, [slug, text],
      )).rows[0]!.id;
      const stubFact = await fact(STUB, "shared claim");
      await fact(CANON, "shared claim");
      const other = await fact("companies/acme", "older claim");
      await e.query(`UPDATE entity_facts SET superseded_by = $1 WHERE id = $2`, [stubFact, other]);
      const pointer = async () => (await e.query<{ s: number | null }>(`SELECT superseded_by AS s FROM entity_facts WHERE id = $1`, [other])).rows[0]!.s;
      const r = await mergePage(s, STUB, CANON);
      expect(await pointer()).toBeNull();
      expect((await undoMergeRecord(s, r.merge_id!)).status).toBe("undone");
      expect(Number(await pointer())).toBe(Number(stubFact));
    });

    it("refuses, changing nothing, when a row the merge moved changed since", async () => {
      const s = db.storage;
      const r = await mergePage(s, STUB, CANON);
      await s.engine().query(`UPDATE links SET type = 'advises' WHERE source_slug = $1 AND target_slug = 'companies/acme'`, [CANON]);
      const after = await state(s, STUB, CANON);
      const u = await undoMergeRecord(s, r.merge_id!);
      expect(u.status).toBe("refused");
      if (u.status === "refused") expect(u.drift).toEqual({ links: 1 });
      expect(await state(s, STUB, CANON)).toEqual(after);
      // A row other writes added to the kept page later does not block the undo, and stays with it.
      await s.engine().query(`UPDATE links SET type = 'works_at' WHERE source_slug = $1 AND target_slug = 'companies/acme'`, [CANON]);
      await addLink(s, { source_slug: "meetings/kickoff", target_slug: CANON, type: "attended" });
      expect((await undoMergeRecord(s, r.merge_id!)).status).toBe("undone");
      expect(await count(s, `SELECT count(*)::int AS n FROM links WHERE target_slug = $1 AND type = 'attended'`, [CANON])).toBe(1);
    });

    it("refuses while a later merge of the same pages is in place, then undoes newest first", async () => {
      const s = db.storage;
      const THIRD = "people/ana-third";
      await putPage(s, { slug: THIRD, type: "person", title: "Ana Lee", markdown_body: "third" });
      const pre = await state(s, STUB, CANON, THIRD);
      const first = await mergePage(s, STUB, CANON);
      const second = await mergePage(s, CANON, THIRD);
      const refused = await undoMergeRecord(s, first.merge_id!);
      expect(refused.status).toBe("refused");
      if (refused.status === "refused") expect(refused.later_merge).toBe(second.merge_id);
      expect((await undoMergeRecord(s, second.merge_id!)).status).toBe("undone");
      expect((await undoMergeRecord(s, first.merge_id!)).status).toBe("undone");
      expect(await state(s, STUB, CANON, THIRD)).toEqual(pre);
    });

    it("refuses when the folded page was written again since the merge", async () => {
      const s = db.storage;
      const r = await mergePage(s, STUB, CANON);
      await s.engine().query(`UPDATE pages SET deleted_at = NULL WHERE slug = $1`, [STUB]);
      const u = await undoMergeRecord(s, r.merge_id!);
      expect(u.status).toBe("refused");
      expect(await count(s, `SELECT count(*)::int AS n FROM entity_merges WHERE undone_at IS NOT NULL`, [])).toBe(0);
    });
  });
}
