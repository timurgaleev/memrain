/**
 * Migration 261 (proposals on a page's row, facts kept for a deleted page):
 * proposals on stored facts read as before, the up is repeatable, and the down
 * refuses while a page-row proposal waits.
 * Value: protects=a clean up and down that loses no waiting decision; fails_when=a column, index or check stays behind,
 * or the down drops a pending proposal; why_new=new columns; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import { addFact } from "../src/core/facts.ts";
import { putPage } from "../src/core/pages.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const columns = async (e: Engine) => (await e.query<{ c: string }>(
  `SELECT column_name AS c FROM information_schema.columns WHERE table_name = 'trust_proposals'
      AND column_name IN ('page_slug', 'fence', 'row_num', 'proposed_row') ORDER BY 1`)).rows.map((r) => r.c);
const indexes = async (e: Engine) => (await e.query(`SELECT 1 FROM pg_indexes WHERE indexname IN ('trust_proposals_pending_row_idx', 'trust_proposals_page_idx')`)).rows.length;
const STATE = JSON.stringify({ old: { tier: "owner", hash: "a" }, new: { tier: "agent", hash: "b" } });

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 261 (${name})`, () => {
  it("applies twice, refuses to go down over a waiting proposal, goes down and up again", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await putPage(db.storage, { slug: "notes/a", markdown_body: "# A" });
      const kept = await addFact(db.storage, { entity_slug: "notes/a", fact: "a kept fact" });
      const gone = await addFact(db.storage, { entity_slug: "notes/a", fact: "a fact of a deleted page" });
      await e.query(`UPDATE entity_facts SET forgotten_at = NOW(), forgotten_cause = 'page_delete' WHERE id = $1`, [gone.id]);
      await e.query(`INSERT INTO trust_proposals (action, guard, source_id, target_id, before_state) VALUES ('forget', 'remote_forget', 'default', $1, $2::text::jsonb)`, [kept.id, STATE]);
      await e.query(`INSERT INTO trust_proposals (action, guard, source_id, page_slug, fence, row_num, before_state) VALUES ('forget', 'page_row', 'default', 'notes/a', 'facts', 1, $1::text::jsonb)`, [STATE]);
      // Neither shape may borrow the other's columns.
      await expect(e.query(`INSERT INTO trust_proposals (action, guard, source_id, page_slug, fence, row_num, target_id, before_state) VALUES ('forget', 'page_row', 'default', 'notes/a', 'facts', 2, $1, $2::text::jsonb)`, [kept.id, STATE])).rejects.toThrow();
      await expect(e.query(`INSERT INTO trust_proposals (action, guard, source_id, before_state) VALUES ('forget', 'remote_forget', 'default', $1::text::jsonb)`, [STATE])).rejects.toThrow();
      await e.exec(readFileSync(join(import.meta.dir, "../src/core/migrations/261_page_row_proposals.sql"), "utf8"));

      await revertLaterThan(e, 261);
      await expect(revertMigration(e, 261)).rejects.toThrow(/await a decision/);
      expect(await columns(e)).toEqual(["fence", "page_slug", "proposed_row", "row_num"]);
      await e.query(`UPDATE trust_proposals SET status = 'rejected', decided_at = NOW(), decided_by = 'operator' WHERE guard = 'page_row'`);
      await revertMigration(e, 261);
      expect(await columns(e)).toEqual([]);
      expect(await indexes(e)).toBe(0);
      expect((await e.query(`SELECT guard FROM trust_proposals`)).rows).toEqual([{ guard: "remote_forget" }]);
      expect((await e.query(`SELECT fact FROM entity_facts`)).rows).toEqual([{ fact: "a kept fact" }]);

      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(261));
      expect(await columns(e)).toHaveLength(4);
      expect(await indexes(e)).toBe(2);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
