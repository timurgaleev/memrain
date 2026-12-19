/**
 * Migration 237 (synthesis_review_queues): the relationship-contradiction
 * review list, the owner's standing questions and the owner's people
 * decisions, each with only its known values, and a down that drops all
 * three when 237 is the latest migration.
 * Value: protects=review and decision records the opt-in synthesis steps rely on; fails_when=a pair is stored
 * twice or out of order, an unknown verdict, status or slug shape is stored, a proposal outlives its page, or the
 * down is not reversible; why_new=new tables; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import { putPage } from "../src/core/pages.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const TABLES = ["edge_contradiction_proposals", "standing_questions", "people_candidates"];
const present = async (e: Engine) => {
  const r = await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM unnest($1::text[]) t WHERE to_regclass(t) IS NOT NULL`, [TABLES]);
  return r.rows[0]!.n;
};
const helper = async (e: Engine) => {
  const r = await e.query<{ a: string | null; b: string | null }>(
    `SELECT to_regprocedure('memrain_page_rules_denied(text,text[])')::text AS a, to_regprocedure('memrain_page_own_sources(text)')::text AS b`);
  const { a, b } = r.rows[0]!;
  if ((a === null) !== (b === null)) throw new Error("migration 237 functions out of step");
  return a !== null;
};
const PROPOSAL = `INSERT INTO edge_contradiction_proposals (subject_slug, link_type, a_slug, b_slug, evidence_hash, verdict, confidence)
  VALUES ('people/ann', 'works_at', $1, $2, 'h1', $3, 0.9)`;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 237 (${name})`, () => {
  it("known values only, one row per pair and slug, proposals gone with a page; down and up again", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      for (const slug of ["people/ann", "companies/acme", "companies/beta"]) await putPage(db.storage, { slug, markdown_body: slug });
      await e.query(PROPOSAL, ["companies/acme", "companies/beta", "conflict"]);
      await expect(e.query(PROPOSAL, ["companies/acme", "companies/beta", "conflict"])).rejects.toThrow();
      await expect(e.query(PROPOSAL, ["companies/beta", "companies/acme", "conflict"])).rejects.toThrow();
      await e.query(`DELETE FROM edge_contradiction_proposals`);
      await expect(e.query(PROPOSAL, ["companies/acme", "companies/beta", "maybe"])).rejects.toThrow();
      await e.query(PROPOSAL, ["companies/acme", "companies/beta", "failed"]);
      await e.query(`DELETE FROM edge_contradiction_proposals`);
      await e.query(PROPOSAL, ["companies/acme", "companies/beta", "compatible"]);
      await e.query(`DELETE FROM pages WHERE slug = 'companies/beta'`);
      expect((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM edge_contradiction_proposals`)).rows[0]!.n).toBe(0);

      await e.query(`INSERT INTO standing_questions (slug, question) VALUES ('synthesis/who-owns-billing', 'Who owns billing?')`);
      await expect(e.query(`INSERT INTO standing_questions (slug, question) VALUES ('notes/x', 'x')`)).rejects.toThrow();
      await e.query(`INSERT INTO people_candidates (slug, status) VALUES ('people/dana', 'approved')`);
      await expect(e.query(`INSERT INTO people_candidates (slug, status) VALUES ('people/eve', 'maybe')`)).rejects.toThrow();
      await expect(e.query(`INSERT INTO people_candidates (slug, status) VALUES ('companies/x', 'approved')`)).rejects.toThrow();

      await revertLaterThan(e, 237);
      await revertMigration(e, 237);
      expect(await present(e)).toBe(0);
      expect(await helper(e)).toBe(false);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(237));
      expect(await present(e)).toBe(3);
      expect(await helper(e)).toBe(true);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
