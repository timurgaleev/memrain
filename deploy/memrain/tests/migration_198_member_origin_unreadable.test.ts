import { describe, expect, it } from "bun:test";
import { runMigrationsSwitched } from "./helpers/collections.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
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

      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      await revertMigration(e, 223);
      await revertMigration(e, 222);
      await revertMigration(e, 221);

      await revertMigration(e, 220);
      await revertMigration(e, 219);
      await revertMigration(e, 218);

      await revertMigration(e, 217);
      await revertMigration(e, 216);
      await revertMigration(e, 215);
      await revertMigration(e, 214);
      await revertMigration(e, 213);
      await revertMigration(e, 212);
      await revertMigration(e, 211);

      await revertMigration(e, 210);
      await revertMigration(e, 209);

      await revertMigration(e, 208);
      await revertMigration(e, 207);

      await revertMigration(e, 206);

      await revertMigration(e, 205);
      await revertMigration(e, 204);
      await revertMigration(e, 203);

      await revertMigration(e, 202);
      await revertMigration(e, 201);
      await revertMigration(e, 200);
      await revertMigration(e, 199);
      await revertMigration(e, 198);
      expect(await hasFunction(e)).toBe(false);
      expect((await runMigrationsSwitched(e)).applied.map(m => m.id)).toEqual([198, 199, 200, 201, 202, 203, 204, 205, 206, 207, 208, 209, 210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227]);
      expect(await hasFunction(e)).toBe(true);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally { await db.close(); }
  });
});
