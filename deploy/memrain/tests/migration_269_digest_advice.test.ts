/**
 * Migration 269 (what the morning digest tells a person to do first): both tables take only a person as recipient, a
 * day is stored once, and the step goes down and up again.
 * Value: protects=one advice per person and day, and a rollback of the release that adds it; fails_when=a row for no
 * person, a second row for a day or a language that is no code is stored, the down leaves a table behind, or the up is
 * not repeatable; why_new=new tables; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const tables = async (e: Engine) => (await e.query<{ t: string }>(
  `SELECT table_name AS t FROM information_schema.tables WHERE table_name IN ('digest_advice', 'digest_advice_prefs') ORDER BY 1`)).rows.map((r) => r.t);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 269 (${name})`, () => {
  it("stores one advice a person and day, refuses anything else, and goes down and up", async () => {
    const db = await open();
    const e = db.storage.engine();
    const refused = async (sql: string) => { await expect(Promise.resolve(e.query(sql))).rejects.toThrow(); };
    try {
      await e.query(`INSERT INTO digest_advice (recipient, day) VALUES ('operator', '2026-12-30'), ('member:m1', '2026-12-30')`);
      await refused(`INSERT INTO digest_advice (recipient, day) VALUES ('operator', '2026-12-30')`);
      await refused(`INSERT INTO digest_advice (recipient, day) VALUES ('member:', '2026-12-30')`);
      await refused(`INSERT INTO digest_advice (recipient, day, items) VALUES ('operator', '2026-12-31', '{}')`);
      await refused(`INSERT INTO digest_advice_prefs (recipient, wanted, language) VALUES ('operator', true, 'English')`);

      await revertLaterThan(e, 269);
      await revertMigration(e, 269);
      expect(await tables(e)).toEqual([]);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(269));
      await e.exec(await Bun.file(new URL("../src/core/migrations/269_digest_advice.sql", import.meta.url)).text());
      expect(await tables(e)).toEqual(["digest_advice", "digest_advice_prefs"]);
    } finally {
      await db.close();
    }
  });
});
