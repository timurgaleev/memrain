import { describe, expect, it } from "bun:test";
import { migrationsThrough } from "./helpers/migration-120.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import type { Engine } from "../src/core/engine/interface.ts";

const hasTable = async (e: Engine) => (await e.query<{ n: number }>(
  `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = 'credential_read_shared'`)).rows[0]!.n === 1;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 200 (${name})`, () => {
  // Value: protects=200 adds the read-shared side table with one switch per credential and only the two
  // credential kinds, restricts the sources groups already share, and the down file drops its tables;
  // fails_when=a second switch row or an unknown kind is accepted, an existing share is not restricted, or 200
  // cannot be reverted and reapplied.
  it("adds credential_read_shared, and reverts and reapplies", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      // 221 dropped the table again; take it back off to see 200's own work.
      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      await revertMigration(e, 223);
      await revertMigration(e, 222);
      await revertMigration(e, 221);
      expect(await hasTable(e)).toBe(true);
      await e.query(`INSERT INTO credential_read_shared (credential_kind, credential_id, actor, via) VALUES ('token', '7', 'ops', 'cli')`);
      await expect(e.query(`INSERT INTO credential_read_shared (credential_kind, credential_id, actor, via) VALUES ('token', '7', 'ops', 'cli')`)).rejects.toThrow();
      await expect(e.query(`INSERT INTO credential_read_shared (credential_kind, credential_id, actor, via) VALUES ('enrollment', 'x', 'ops', 'cli')`)).rejects.toThrow();
      await expect(e.query(`INSERT INTO credential_read_shared (credential_kind, credential_id, actor, via) VALUES ('client', 'c', 'ops', 'app')`)).rejects.toThrow();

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
      expect(await hasTable(e)).toBe(false);
      // A source a group already shares is restricted by the forward run, with a migration audit row.
      await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('wiki', 'vault', '/wiki/')`);
      await e.query(`INSERT INTO groups (id) VALUES ('crew')`);
      await e.query(`INSERT INTO group_sources (group_id, source_id) VALUES ('crew', 'wiki')`);
      const through = migrationsThrough(220);
      try {
        expect((await runMigrations(e, through.dir)).applied.map(m => m.id)).toEqual([200, 201, 202, 203, 204, 205, 206, 207, 208, 209, 210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220]);
      } finally { through.cleanup(); }
      expect(await hasTable(e)).toBe(true);
      expect((await e.query(`SELECT 1 FROM credential_read_shared`)).rows).toEqual([]);
      expect((await e.query(`SELECT source_id, via FROM source_share_restrictions`)).rows).toEqual([{ source_id: "wiki", via: "migration" }]);
      expect((await e.query(`SELECT source_id, action FROM source_share_restriction_audit`)).rows).toEqual([{ source_id: "wiki", action: "restrict" }]);
      // A deleted source takes its restriction with it.
      await e.query(`DELETE FROM sources WHERE id = 'wiki'`);
      expect((await e.query(`SELECT 1 FROM source_share_restrictions`)).rows).toEqual([]);
      // 221 then removes the lists again (an empty brain is switched by it).
      expect((await runMigrations(e)).applied.map(m => m.id)).toEqual([221, 222, 223, 224, 225, 226, 227]);
      expect(await hasTable(e)).toBe(false);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally { await db.close(); }
  });
});
