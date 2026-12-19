/**
 * Migration 238 (page_version_prunes, page_version_pruned_hashes): one row
 * per owner-run prune with non-negative counts and a well-formed export
 * checksum, the pruned content hashes per page (gone with the page), and a
 * down that drops both when 238 is the latest migration.
 * Value: protects=the doctor's record that history was pruned and where its undo lives; fails_when=a negative count or
 * a malformed checksum is stored, or the down is not reversible; why_new=new table; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import { putPage } from "../src/core/pages.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const has = async (e: Engine) => (await e.query<{ t: string | null }>(
  `SELECT COALESCE(to_regclass('page_version_prunes')::text, to_regclass('page_version_pruned_hashes')::text) AS t`)).rows[0]!.t !== null;
const INSERT = `INSERT INTO page_version_prunes (pages, versions, bytes, plan_hash, export_file, export_sha256) VALUES (1, $1, 10, 'h', '/x.jsonl', $2)`;
const SHA = "a".repeat(64);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 238 (${name})`, () => {
  it("records prunes with sane counts and checksums; down and up again", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(INSERT, [3, SHA]);
      await expect(e.query(INSERT, [-1, SHA])).rejects.toThrow();
      await expect(e.query(INSERT, [3, "not-a-sha"])).rejects.toThrow();
      expect((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM page_version_prunes`)).rows[0]!.n).toBe(1);
      await putPage(db.storage, { slug: "notes/p", markdown_body: "x" });
      const HASH = `INSERT INTO page_version_pruned_hashes (slug, content_hash, written_at, version_n, prune_id) SELECT $1, 'h1', now(), 1, id FROM page_version_prunes`;
      await e.query(HASH, ["notes/p"]);
      await expect(e.query(HASH, ["notes/none"])).rejects.toThrow();
      await e.query(`DELETE FROM pages WHERE slug = 'notes/p'`);
      expect((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM page_version_pruned_hashes`)).rows[0]!.n).toBe(0);

      await revertLaterThan(e, 238);
      await revertMigration(e, 238);
      expect(await has(e)).toBe(false);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(238));
      expect(await has(e)).toBe(true);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
