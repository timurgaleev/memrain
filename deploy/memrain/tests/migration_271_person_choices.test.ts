/**
 * Migration 271 (who may use a personal feature, and what a person lets a model read): only known features, modes,
 * people and kinds are stored, a deleted group leaves the list, and the step goes down and up again.
 * Value: protects=an audience that never widens by itself, and a rollback of the release that adds it; fails_when=an
 * unknown feature, mode, kind or person is stored, a deleted group stays listed or turns "groups" into everyone, the
 * down leaves a table behind, or the up is not repeatable; why_new=new tables; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const TABLES = ["feature_audience", "feature_audience_groups", "person_reading"];
const tables = async (e: Engine) => (await e.query<{ t: string }>(
  `SELECT table_name AS t FROM information_schema.tables WHERE table_name = ANY($1::text[]) ORDER BY 1`, [TABLES])).rows.map((r) => r.t);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 271 (${name})`, () => {
  it("stores only what it knows, drops a deleted group, and goes down and up", async () => {
    const db = await open();
    const e = db.storage.engine();
    const refused = async (sql: string) => { await expect(Promise.resolve(e.query(sql))).rejects.toThrow(); };
    try {
      await e.query(`INSERT INTO groups (id) VALUES ('staff')`);
      await e.query(`INSERT INTO feature_audience (feature, mode) VALUES ('promises', 'groups')`);
      await e.query(`INSERT INTO feature_audience_groups (feature, group_id) VALUES ('promises', 'staff')`);
      await refused(`INSERT INTO feature_audience (feature, mode) VALUES ('search', 'everyone')`);
      await refused(`INSERT INTO feature_audience (feature, mode) VALUES ('digest', 'nobody')`);
      await refused(`INSERT INTO feature_audience_groups (feature, group_id) VALUES ('promises', 'gone')`);
      await e.query(`DELETE FROM groups WHERE id = 'staff'`);
      expect((await e.query(`SELECT 1 FROM feature_audience_groups`)).rows).toEqual([]);
      expect((await e.query(`SELECT mode FROM feature_audience`)).rows).toEqual([{ mode: "groups" }]);

      await e.query(`INSERT INTO person_reading (recipient, promise_kinds, replies) VALUES ('operator', NULL, true), ('member:m1', '{mail,file}', NULL)`);
      await refused(`INSERT INTO person_reading (recipient, promise_kinds) VALUES ('member:', '{mail}')`);
      await refused(`INSERT INTO person_reading (recipient, promise_kinds) VALUES ('member:m2', '{mail,diary}')`);

      await revertLaterThan(e, 271);
      await revertMigration(e, 271);
      expect(await tables(e)).toEqual([]);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(271));
      await e.exec(await Bun.file(new URL("../src/core/migrations/271_person_choices.sql", import.meta.url)).text());
      expect(await tables(e)).toEqual(TABLES);
    } finally {
      await db.close();
    }
  });
});
