/**
 * Migration 236 (entity_merges): one record per merge with its changes, a
 * merge never into itself, gone with its source, and a down that drops the
 * table when 236 is the latest migration.
 * Value: protects=the undo record of every page merge; fails_when=a self-merge is stored, a record outlives its
 * source, or the down is not reversible; why_new=new table; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const has = async (e: Engine) => (await e.query<{ t: string | null }>(`SELECT to_regclass('entity_merges')::text AS t`)).rows[0]!.t !== null;
const INSERT = `INSERT INTO entity_merges (source_id, from_slug, to_slug, changes, stub_deleted_at) VALUES ($1, $2, $3, '{}'::jsonb, now())`;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 236 (${name})`, () => {
  it("records merges, refuses a self-merge, cascades with the source; down and up again", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('s2', 'other', 's2/') ON CONFLICT DO NOTHING`);
      await e.query(INSERT, ["default", "people/a", "people/b"]);
      await e.query(INSERT, ["s2", "people/a", "people/b"]);
      await expect(e.query(INSERT, ["default", "people/a", "people/a"])).rejects.toThrow();
      await expect(e.query(INSERT, ["nope", "people/a", "people/b"])).rejects.toThrow();
      await e.query(`DELETE FROM sources WHERE id = 's2'`);
      expect((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM entity_merges`)).rows[0]!.n).toBe(1);

      await revertLaterThan(e, 236);
      await revertMigration(e, 236);
      expect(await has(e)).toBe(false);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(236));
      expect(await has(e)).toBe(true);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
