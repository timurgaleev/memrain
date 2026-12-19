/**
 * Migration 233 (learned_items): the learned note's pointers take only known
 * kinds and states, one row per target, go with their source, and the down
 * drops the table when it is the latest migration.
 * Value: protects=one stable id per target and a decision that always carries its time; fails_when=a target is
 * recorded twice, an unknown kind or state is stored, a pointer outlives its source, or the down is not
 * reversible; why_new=new table; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const has = async (e: Engine) => (await e.query<{ t: string | null }>(`SELECT to_regclass('learned_items')::text AS t`)).rows[0]!.t !== null;
const INSERT = `INSERT INTO learned_items (source_id, kind, target_key, happened_at, state, decided_at) VALUES ($1, $2, $3, now(), $4, $5)`;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 233 (${name})`, () => {
  it("one pointer per target, known kinds and states only, gone with its source; down and up again", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('notes-l', 'vault', '/notes-l/')`);
      await e.query(INSERT, ["notes-l", "fact_added", "12", "pending", null]);
      await expect(e.query(INSERT, ["notes-l", "fact_added", "12", "pending", null])).rejects.toThrow();
      await expect(e.query(INSERT, ["notes-l", "rumour", "13", "pending", null])).rejects.toThrow();
      await expect(e.query(INSERT, ["notes-l", "fact_added", "14", "maybe", null])).rejects.toThrow();
      await expect(e.query(INSERT, ["notes-l", "fact_added", "15", "kept", null])).rejects.toThrow();
      await e.query(INSERT, ["notes-l", "page_filled", "notes/x#2", "kept", new Date()]);
      await e.query(`DELETE FROM sources WHERE id = 'notes-l'`);
      expect((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM learned_items`)).rows[0]!.n).toBe(0);

      await revertLaterThan(e, 233);
      await revertMigration(e, 233);
      expect(await has(e)).toBe(false);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(233));
      expect(await has(e)).toBe(true);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
