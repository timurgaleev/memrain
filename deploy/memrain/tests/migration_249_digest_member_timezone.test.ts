/**
 * Migration 249 (a member's own digest time zone): the column takes a zone
 * name and nothing else shaped like SQL, and the down drops it cleanly.
 * Value: protects=a clean up, down and up again; fails_when=the down leaves the column, the up is not repeatable, or
 * the column takes a value that is no zone name; why_new=a new column; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import { registerSource } from "../src/core/sources.ts";
import { addMember } from "../src/core/members.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const column = async (e: Engine) => (await e.query<{ n: number }>(
  `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'members' AND column_name = 'digest_timezone'`)).rows[0]!.n === 1;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 249 (${name})`, () => {
  it("adds members.digest_timezone; the down drops it and the up comes back", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: "person-a", kind: "vault", pathPrefix: "/person-a" });
      await addMember(e, "ann", { personalSource: "person-a" }, { actor: "t", via: "cli" });
      await e.query(`UPDATE members SET digest_timezone = 'America/Argentina/Buenos_Aires' WHERE id = 'ann'`);
      await expect(e.query(`UPDATE members SET digest_timezone = 'x''; DROP TABLE members' WHERE id = 'ann'`)).rejects.toThrow();

      await revertLaterThan(e, 249);
      await revertMigration(e, 249);
      expect(await column(e)).toBe(false);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(249));
      expect(await column(e)).toBe(true);
      expect((await e.query(`SELECT digest_timezone FROM members`)).rows).toEqual([{ digest_timezone: null }]);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
