/**
 * Migration 257 (a person's own names and private senders): both lists start
 * empty and are bounded, any write that marks the person removed clears them,
 * and the down drops all of it.
 * Value: protects=a clean up, down and up again, and no list left behind a removed person whichever path removes them;
 * fails_when=the down leaves a column or the trigger, the up is not repeatable, or a removal keeps a list; why_new=new
 * columns and a trigger; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import { registerSource } from "../src/core/sources.ts";
import { addMember } from "../src/core/members.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const left = async (e: Engine) => (await e.query<{ n: number }>(
  `SELECT (SELECT count(*) FROM information_schema.columns WHERE table_name = 'members' AND column_name IN ('own_names', 'private_senders', 'preferences_rev'))::int
        + (SELECT count(*) FROM pg_trigger WHERE tgname = 'memrain_member_preferences_clear')::int
        + (SELECT count(*) FROM pg_proc WHERE proname = 'memrain_member_preferences_clear')::int AS n`)).rows[0]!.n;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 257 (${name})`, () => {
  it("adds the bounded lists, clears them with the person, and goes down and up again", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: "person-a", kind: "vault", pathPrefix: "/person-a" });
      await addMember(e, "ann", { personalSource: "person-a" }, { actor: "t", via: "cli" });
      const lists = async () => (await e.query(`SELECT own_names, private_senders, preferences_rev FROM members WHERE id = 'ann'`)).rows;
      expect(await lists()).toEqual([{ own_names: [], private_senders: [], preferences_rev: 0 }]);
      await expect(e.query(`UPDATE members SET own_names = array_fill('n'::text, ARRAY[21])`)).rejects.toThrow();
      await expect(e.query(`UPDATE members SET private_senders = array_fill('s'::text, ARRAY[201])`)).rejects.toThrow();
      await expect(e.query(`UPDATE members SET own_names = ARRAY[NULL::text]`)).rejects.toThrow();

      await e.query(`UPDATE members SET own_names = '{Annie}', private_senders = '{@clinic.example}'`);
      await e.query(`UPDATE members SET status = 'disabled'`);
      expect(await lists()).toMatchObject([{ own_names: ["Annie"], private_senders: ["@clinic.example"] }]);
      await e.query(`UPDATE members SET status = 'removed', removed_at = now()`);
      expect(await lists()).toMatchObject([{ own_names: [], private_senders: [] }]);

      expect(await left(e)).toBe(5);
      await revertLaterThan(e, 257);
      await revertMigration(e, 257);
      expect(await left(e)).toBe(0);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(257));
      expect(await left(e)).toBe(5);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
