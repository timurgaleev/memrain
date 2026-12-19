/**
 * Migration 234 (contacts source): `contacts` is a source kind, every
 * contacts source is owner-only whatever an insert or update says, its pages
 * are stamped external, its identity reviews go with the source, and the
 * down refuses while a contacts source exists and otherwise restores 233.
 * Value: protects=owner-only contacts at the database; fails_when=a contacts source can be stored or set
 * shared, its pages read as the owner's own words, a review outlives its source, or the down is not
 * reversible; why_new=new kind, trigger and table; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const ownerOnly = async (e: Engine, id: string) =>
  (await e.query<{ o: boolean }>(`SELECT owner_only AS o FROM sources WHERE id = $1`, [id])).rows[0]!.o;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 234 (${name})`, () => {
  it("contacts sources are owner-only and external; reviews go with the source; down refuses, then reverts", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(`INSERT INTO sources (id, kind, path_prefix, owner_only) VALUES ('book', 'contacts', '/book/', false)`);
      expect(await ownerOnly(e, "book")).toBe(true);
      await e.query(`UPDATE sources SET owner_only = false WHERE id = 'book'`);
      expect(await ownerOnly(e, "book")).toBe(true);
      expect((await e.query<{ t: string }>(`SELECT memrain_write_trust_tier('operator', 'book') AS t`)).rows[0]!.t).toBe("external");
      await expect(e.query(`UPDATE sources SET kind = 'vault' WHERE id = 'book'`)).rejects.toThrow(/stays a contacts source/);
      await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('notes-c', 'vault', '/notes-c/')`);
      expect(await ownerOnly(e, "notes-c")).toBe(false);

      await e.query(`INSERT INTO contact_identity_reviews (source_id, contact_slug, candidates) VALUES ('book', 'people/contact-1', ARRAY['people/a', 'people/b'])`);
      await expect(e.query(`INSERT INTO contact_identity_reviews (source_id, contact_slug, candidates) VALUES ('book', 'people/contact-2', ARRAY['people/a'])`)).rejects.toThrow();

      await revertLaterThan(e, 234);
      await expect(revertMigration(e, 234)).rejects.toThrow(/contacts source exists/);
      await e.query(`DELETE FROM sources WHERE id = 'book'`);
      expect((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM contact_identity_reviews`)).rows[0]!.n).toBe(0);
      await revertMigration(e, 234);
      expect((await e.query<{ t: string | null }>(`SELECT to_regclass('contact_identity_reviews')::text AS t`)).rows[0]!.t).toBeNull();
      await expect(e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('book2', 'contacts', '/book2/')`)).rejects.toThrow();

      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(234));
      await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('book3', 'contacts', '/book3/')`);
      expect(await ownerOnly(e, "book3")).toBe(true);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
