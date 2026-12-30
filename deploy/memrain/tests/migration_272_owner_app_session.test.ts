/**
 * Migration 272 (a web session opened with an admin passkey): the new kind of session and its wait are stored, no
 * session of a member changes, and the step goes down and up again.
 * Value: protects=a member's open session through the upgrade and the way back, and a rollback of the release that
 * adds it; fails_when=an unknown kind of session is stored, the down keeps an owner's session or drops a member's, or
 * the up is not repeatable; why_new=widened check and new column; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const add = (e: Engine, hash: string, via: string, wait: string | null = null) => e.query(
  `INSERT INTO member_web_sessions (id_hash, member_id, via, expires_at${wait ? ", wait_until" : ""})
   VALUES ($1, 'alice', $2, now() + interval '1 day'${wait ? `, ${wait}` : ""})`, [hash, via]);
const sessions = async (e: Engine) => (await e.query<{ id_hash: string }>(`SELECT id_hash FROM member_web_sessions ORDER BY 1`)).rows.map((r) => r.id_hash);
const hasWait = async (e: Engine) => (await e.query(
  `SELECT 1 FROM information_schema.columns WHERE table_name = 'member_web_sessions' AND column_name = 'wait_until'`)).rows.length === 1;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 272 (${name})`, () => {
  it("adds the owner's session and its wait, keeps every member's, and goes down and up", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(`INSERT INTO members (id) VALUES ('alice')`);
      for (const via of ["passkey", "invite", "oidc"]) await add(e, via, via);
      await add(e, "owner", "admin_passkey", "now() + interval '1 hour'");
      await expect(Promise.resolve(add(e, "x", "cookie"))).rejects.toThrow();

      await revertLaterThan(e, 272);
      await revertMigration(e, 272);
      // The release before knows neither the owner's session nor its wait; the members' stay signed in.
      expect(await sessions(e)).toEqual(["invite", "oidc", "passkey"]);
      expect(await hasWait(e)).toBe(false);
      await expect(Promise.resolve(add(e, "x", "admin_passkey"))).rejects.toThrow();

      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(272));
      await e.exec(await Bun.file(new URL("../src/core/migrations/272_owner_app_session.sql", import.meta.url)).text());
      expect(await sessions(e)).toEqual(["invite", "oidc", "passkey"]);
      expect((await e.query(`SELECT 1 FROM member_web_sessions WHERE wait_until IS NOT NULL`)).rows).toEqual([]);
      await add(e, "owner", "admin_passkey", "now()");
    } finally {
      await db.close();
    }
  });
});
