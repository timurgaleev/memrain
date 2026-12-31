/**
 * Migration 278 (notes sent to the Telegram bot get their own choice): what a person had on stays on, what was off
 * stays off, the brain's own switches are not written, and the step goes down and up again without switching on the
 * reading of somebody who refused one of the two.
 * Value: protects=no paid reading switched on or off by the update; fails_when=Telegram notes start being read for a
 * person who had them off, stop for one who had them on, or the brain's switch is stored where the environment
 * says otherwise; why_new=a kind split in two; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { runApplyMigrations } from "../src/commands/apply-migrations.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";

setDefaultTimeout(60_000);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 278 (${name})`, () => {
  it("copies a person's choice made for both, both ways", async () => {
    const db = await open();
    const e = db.storage.engine();
    const kinds = async () => Object.fromEntries((await e.query<{ recipient: string; promise_kinds: string[] | null }>(
      `SELECT recipient, promise_kinds FROM person_reading`)).rows.map((r) => [r.recipient, r.promise_kinds]));
    const stored = async () => (await e.query(`SELECT key, value FROM runtime_config WHERE key LIKE 'MEMRAIN_LOOPS_EXTRACT%'`)).rows;
    const VOICE = [{ key: "MEMRAIN_LOOPS_EXTRACT_VOICE", value: "0" }];
    try {
      await revertLaterThan(e, 278);
      await revertMigration(e, 278);
      await expect(Promise.resolve(e.query(`INSERT INTO person_reading (recipient, promise_kinds) VALUES ('member:x', '{telegram}')`))).rejects.toThrow();
      await e.query(`INSERT INTO person_reading (recipient, promise_kinds) VALUES ('operator', NULL), ('member:on', '{mail,voice}'), ('member:off', '{mail}'), ('member:none', '{}')`);
      await e.query(`INSERT INTO runtime_config (key, value) VALUES ('MEMRAIN_LOOPS_EXTRACT_VOICE', '0')`);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(278));
      const after = { operator: null, "member:on": ["mail", "voice", "telegram"], "member:off": ["mail"], "member:none": [] };
      expect([await kinds(), await stored()]).toEqual([after, VOICE]);
      // Run twice, nothing is added twice.
      await e.exec(await Bun.file(new URL("../src/core/migrations/278_telegram_reading_choice.sql", import.meta.url)).text());
      expect(await kinds()).toEqual(after);

      // Going back, one choice stands for both again: a yes to only one of the two is not a yes to the other.
      await revertLaterThan(e, 278);
      await e.query(`INSERT INTO person_reading (recipient, promise_kinds) VALUES ('member:voice', '{mail,voice}'), ('member:telegram', '{telegram,note}')`);
      const only = { "member:voice": ["mail"], "member:telegram": ["note"] };
      for (const key of ["MEMRAIN_LOOPS_EXTRACT_TELEGRAM", "MEMEX_LOOPS_EXTRACT_TELEGRAM"]) {
        await e.query(`INSERT INTO runtime_config (key, value) VALUES ($1, '0')`, [key]);
        // Clearing it first would have it follow the VoiceNotes switch, and a refused reading start.
        await expect(revertMigration(e, 278)).rejects.toThrow(/set MEMRAIN_LOOPS_EXTRACT to 0.*either is off, set MEMRAIN_LOOPS_EXTRACT_VOICE to 0.*Check.*only then clear MEMRAIN_LOOPS_EXTRACT_TELEGRAM and MEMEX_LOOPS_EXTRACT_TELEGRAM/s);
        await e.query(`DELETE FROM runtime_config WHERE key = $1`, [key]);
      }
      // The database cannot see a switch set in the environment, so the command looks there.
      for (const key of ["MEMRAIN_LOOPS_EXTRACT_TELEGRAM", "MEMEX_LOOPS_EXTRACT_TELEGRAM"]) {
        process.env[key] = "0";
        try {
          await expect(runApplyMigrations({ down: 278, yes: true, storage: db.storage })).rejects.toThrow(/either is off, set MEMRAIN_LOOPS_EXTRACT_VOICE to 0.*only then clear/s);
        } finally { delete process.env[key]; }
      }
      expect((await e.query(`SELECT 1 FROM migrations WHERE id = 278`)).rows).toHaveLength(1);
      await revertMigration(e, 278);
      expect([await kinds(), await stored()]).toEqual([{ ...after, "member:on": ["mail", "voice"], ...only }, VOICE]);
      await runMigrations(e);
      expect(await kinds()).toEqual({ ...after, ...only });
    } finally {
      await db.close();
    }
  });
});
