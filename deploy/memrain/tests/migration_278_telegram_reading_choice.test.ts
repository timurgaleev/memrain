/**
 * Migration 278 (notes sent to the Telegram bot get their own choice): what a person had on stays on, what was off
 * stays off, the brain's own switches are not written, and the step goes down and up again.
 * Value: protects=no paid reading switched on or off by the update; fails_when=Telegram notes start being read for a
 * person who had them off, stop for one who had them on, or the brain's switch is stored where the environment
 * says otherwise; why_new=a kind split in two; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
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

      await revertLaterThan(e, 278);
      await revertMigration(e, 278);
      expect([await kinds(), await stored()]).toEqual([{ ...after, "member:on": ["mail", "voice"] }, VOICE]);
      await runMigrations(e);
      expect(await kinds()).toEqual(after);
    } finally {
      await db.close();
    }
  });
});
