import { describe, expect, it } from "bun:test";
import { runMigrationsSwitched } from "./helpers/collections.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import type { Engine } from "../src/core/engine/interface.ts";

const hasFunction = async (e: Engine) => (await e.query<{ n: number }>(
  `SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'memrain_origin_unreadable'`)).rows[0]!.n === 1;

const unreadable = async (e: Engine, readset: string[] | null) => (await e.query<{ u: boolean }>(
  `SELECT memrain_origin_unreadable('fact', '7', $1::text[]) AS u`, [readset])).rows[0]!.u;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 198 (${name})`, () => {
  // Value: protects=the lineage test hides a row when a recorded origin is outside the read set (a deleted
  // source included), never with a NULL read set, and 198 reverts and reapplies cleanly; fails_when=a parameter is shadowed
  // by a column, a NULL read set hides rows, or the down file leaves the function behind.
  it("adds memrain_origin_unreadable, and reverts and reapplies", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      expect(await hasFunction(e)).toBe(true);
      await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('person-a', 'other', '/pa/'), ('team', 'other', '/team/')`);
      await e.query(`INSERT INTO derived_origins (row_kind, row_id, origin_source_id) VALUES ('fact', '7', 'person-a'), ('fact', '8', 'person-a'), ('fact', '8', 'gone')`);
      expect(await unreadable(e, ["team"])).toBe(true);
      expect(await unreadable(e, ["team", "person-a"])).toBe(false);
      expect(await unreadable(e, null)).toBe(false);
      // An origin whose source was deleted is in no read set: its rows stay closed.
      expect((await e.query<{ u: boolean }>(`SELECT memrain_origin_unreadable('fact', '8', ARRAY['team', 'person-a']) AS u`)).rows[0]!.u).toBe(true);
      expect((await e.query<{ u: boolean }>(`SELECT memrain_origin_unreadable('timeline', '7', ARRAY['team']) AS u`)).rows[0]!.u).toBe(false);

      await revertLaterThan(e, 197);
      expect(await hasFunction(e)).toBe(false);
      expect((await runMigrationsSwitched(e)).applied.map(m => m.id)).toEqual(migrationIdsFrom(198));
      expect(await hasFunction(e)).toBe(true);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally { await db.close(); }
  });
});
