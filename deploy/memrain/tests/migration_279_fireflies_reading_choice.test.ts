/**
 * Migration 279 (meetings from Fireflies get their own choice): what a person had on stays on, what was off stays off,
 * the brain's own switches are not written, and going back never starts a reading the person had said no to.
 * Value: protects=no paid reading switched on or off by the update or its way back; fails_when=Fireflies meetings start
 * being read for a person who had meetings off, stop for one who had them on, or going back reads the service a person
 * had left out; why_new=a kind split in two; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { runApplyMigrations } from "../src/commands/apply-migrations.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";

setDefaultTimeout(60_000);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 279 (${name})`, () => {
  it("copies a person's choice made for both, and goes back without starting anything", async () => {
    const db = await open();
    const e = db.storage.engine();
    const kinds = async () => Object.fromEntries((await e.query<{ recipient: string; promise_kinds: string[] | null }>(
      `SELECT recipient, promise_kinds FROM person_reading`)).rows.map((r) => [r.recipient, r.promise_kinds]));
    const stored = async () => (await e.query(`SELECT key, value FROM runtime_config WHERE key LIKE 'MEMRAIN_LOOPS_EXTRACT%'`)).rows;
    const MEETINGS = [{ key: "MEMRAIN_LOOPS_EXTRACT_MEETINGS", value: "1" }];
    try {
      await revertLaterThan(e, 279);
      await revertMigration(e, 279);
      await expect(Promise.resolve(e.query(`INSERT INTO person_reading (recipient, promise_kinds) VALUES ('member:x', '{fireflies}')`))).rejects.toThrow();
      await e.query(`INSERT INTO person_reading (recipient, promise_kinds) VALUES ('operator', NULL), ('member:on', '{mail,meeting}'), ('member:off', '{mail}'), ('member:none', '{}')`);
      await e.query(`INSERT INTO runtime_config (key, value) VALUES ('MEMRAIN_LOOPS_EXTRACT_MEETINGS', '1')`);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(279));
      const after = { operator: null, "member:on": ["mail", "meeting", "fireflies"], "member:off": ["mail"], "member:none": [] };
      expect([await kinds(), await stored()]).toEqual([after, MEETINGS]);
      // Run twice, nothing is added twice.
      await e.exec(await Bun.file(new URL("../src/core/migrations/279_fireflies_reading_choice.sql", import.meta.url)).text());
      expect(await kinds()).toEqual(after);

      await e.query(`INSERT INTO person_reading (recipient, promise_kinds) VALUES ('member:teams', '{mail,meeting}'), ('member:fireflies', '{mail,fireflies}')`);
      await revertLaterThan(e, 279);
      // The brain has its own Fireflies switch: the release before would read both on the other one, so going back waits.
      await e.query(`INSERT INTO runtime_config (key, value) VALUES ('MEMRAIN_LOOPS_EXTRACT_FIREFLIES', '0')`);
      await expect(revertMigration(e, 279)).rejects.toThrow("only then clear MEMRAIN_LOOPS_EXTRACT_FIREFLIES");
      await e.query(`DELETE FROM runtime_config WHERE key = 'MEMRAIN_LOOPS_EXTRACT_FIREFLIES'`);
      // The database cannot see a switch set in the environment, so the command looks there.
      for (const key of ["MEMRAIN_LOOPS_EXTRACT_FIREFLIES", "MEMEX_LOOPS_EXTRACT_FIREFLIES"]) {
        process.env[key] = "0";
        try {
          await expect(runApplyMigrations({ down: 279, yes: true, storage: db.storage })).rejects.toThrow(/either is off, set MEMRAIN_LOOPS_EXTRACT_MEETINGS to 0.*only then clear/s);
        } finally { delete process.env[key]; }
      }
      expect((await e.query(`SELECT 1 FROM migrations WHERE id = 279`)).rows).toHaveLength(1);
      await revertMigration(e, 279);
      expect([await kinds(), await stored()]).toEqual([{ ...after, "member:on": ["mail", "meeting"], "member:teams": ["mail"], "member:fireflies": ["mail"] }, MEETINGS]);
      await runMigrations(e);
      expect(await kinds()).toEqual({ ...after, "member:teams": ["mail"], "member:fireflies": ["mail"] });
    } finally {
      await db.close();
    }
  });
});
