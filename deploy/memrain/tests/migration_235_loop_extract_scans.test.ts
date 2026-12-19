/**
 * Migration 235 (loop_extract_scans): one row per page with the revision the
 * loops extractor read, known outcomes only, gone with the page or the
 * source, and a down that drops it when 235 is the latest migration.
 * Value: protects=paid-once-per-revision bookkeeping; fails_when=a page is recorded twice, an unknown
 * outcome is stored, a row outlives its page, or the down is not reversible; why_new=new table; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import { putPage } from "../src/core/pages.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const has = async (e: Engine) => (await e.query<{ t: string | null }>(`SELECT to_regclass('loop_extract_scans')::text AS t`)).rows[0]!.t !== null;
const INSERT = `INSERT INTO loop_extract_scans (source_id, page_slug, content_hash, outcome, loops) VALUES ('default', $1, 'h1', $2, $3)`;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 235 (${name})`, () => {
  it("one row per page, known outcomes only, gone with its page; down and up again", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await putPage(db.storage, { slug: "mail/t1", markdown_body: "thread" });
      await e.query(INSERT, ["mail/t1", "extracted", 2]);
      await expect(e.query(INSERT, ["mail/t1", "empty", 0])).rejects.toThrow();
      await expect(e.query(INSERT, ["mail/none", "empty", 0])).rejects.toThrow();
      await e.query(`DELETE FROM loop_extract_scans`);
      await expect(e.query(INSERT, ["mail/t1", "maybe", 0])).rejects.toThrow();
      await e.query(INSERT, ["mail/t1", "empty", 0]);
      await e.query(`DELETE FROM pages WHERE slug = 'mail/t1'`);
      expect((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM loop_extract_scans`)).rows[0]!.n).toBe(0);

      await revertLaterThan(e, 235);
      await revertMigration(e, 235);
      expect(await has(e)).toBe(false);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(235));
      expect(await has(e)).toBe(true);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
