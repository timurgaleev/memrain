/**
 * Migration 273 (a passkey confirmation kept with a web session): it is stored with the session, no session ends, and the step
 * goes down and up again.
 * Value: protects=everybody's open session through the upgrade and the way back; fails_when=the step or its down drops
 * a session, or the up is not repeatable; why_new=new column; seam=none
 */
import { expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";

setDefaultTimeout(60_000);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) it(`keeps every session down and up (${name})`, async () => {
  const db = await open();
  const e = db.storage.engine();
  const sessions = async () => (await e.query(`SELECT id_hash FROM member_web_sessions WHERE revoked_at IS NULL`)).rows;
  try {
    await e.query(`INSERT INTO members (id) VALUES ('alice')`);
    await e.query(`INSERT INTO member_web_sessions (id_hash, member_id, via, expires_at, confirmed_until, confirm_hash) VALUES ('h', 'alice', 'passkey', now() + interval '1 day', now(), 'c')`);
    await revertLaterThan(e, 273);
    await revertMigration(e, 273);
    expect(await sessions()).toEqual([{ id_hash: "h" }]);
    for (const c of ["confirmed_until", "confirm_hash"]) await expect(Promise.resolve(e.query(`SELECT ${c} FROM member_web_sessions`))).rejects.toThrow();
    expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(273));
    await e.exec(await Bun.file(new URL("../src/core/migrations/273_app_session_confirm.sql", import.meta.url)).text());
    expect((await e.query(`SELECT id_hash, confirmed_until, confirm_hash FROM member_web_sessions`)).rows).toEqual([{ id_hash: "h", confirmed_until: null, confirm_hash: null }]);
  } finally {
    await db.close();
  }
});
