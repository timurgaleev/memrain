/**
 * Migration 239 (agent_onboarding): the owner's job answers and the
 * first-session state take only their two key shapes and an object state, and
 * the down drops the table when it is the latest migration.
 * Value: protects=one row per job signal and one first-session row; fails_when=an unknown key or a non-object
 * state is stored, or the down is not reversible; why_new=new table; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const has = async (e: Engine) => (await e.query<{ t: string | null }>(`SELECT to_regclass('agent_onboarding')::text AS t`)).rows[0]!.t !== null;
const INSERT = `INSERT INTO agent_onboarding (key, state) VALUES ($1, $2::text::jsonb)`;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 239 (${name})`, () => {
  it("two key shapes, object state, one row per key; down and up again", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(INSERT, ["first_session", "{\"sessions\": 1}"]);
      await e.query(INSERT, ["job:owe_reply", "{\"decision\": \"declined\"}"]);
      await expect(e.query(INSERT, ["job:owe_reply", "{}"])).rejects.toThrow();
      await expect(e.query(INSERT, ["other", "{}"])).rejects.toThrow();
      await expect(e.query(INSERT, ["job:Bad-Name", "{}"])).rejects.toThrow();
      await expect(e.query(INSERT, ["job:x", "[1]"])).rejects.toThrow();

      await revertLaterThan(e, 239);
      await revertMigration(e, 239);
      expect(await has(e)).toBe(false);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(239));
      expect(await has(e)).toBe(true);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
