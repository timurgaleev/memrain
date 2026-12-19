/**
 * Migration 229: the slot_dimension check widens to the typed vocabulary and
 * the facts keyword index appears. Its down file narrows the check back and
 * drops the index, refuses while a row carries a typed slot, and refuses
 * unless 229 is the latest migration.
 * Value: protects=typed slots (scoped lead/vendor included) are storable only in canonical form, and a down never
 * fails half-way on a typed row; fails_when=a malformed slot is accepted, the down narrows the check over a typed row,
 * or the down leaves the index behind.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const index = async (e: Engine) => (await e.query<{ t: string | null }>(`SELECT to_regclass('idx_entity_facts_terms')::text AS t`)).rows[0]!.t !== null;
const setSlot = (e: Engine, id: number, dim: string) => e.query(`UPDATE entity_facts SET slot_dimension = $2, slot_value = 'x', slot_value_hash = 'h' WHERE id = $1`, [id, dim]);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 229 (${name})`, () => {
  it("widens the slot check and adds the keyword index; its down keeps typed slots", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      expect(await index(e)).toBe(true);
      const id = Number((await e.query<{ id: number }>(
        `INSERT INTO entity_facts (entity_slug, fact, source_slug) VALUES ('companies/acme-example', 'Bob runs ops', 'notes/a') RETURNING id`)).rows[0]!.id);
      for (const ok of ["team", "lead", "lead:ops", "vendor:cloud_hosting", "employer"]) await setSlot(e, id, ok);
      for (const bad of ["lead:Ops", "team:x", "lead:", "hobby", "vendor:a-b"]) await expect(setSlot(e, id, bad)).rejects.toThrow();

      await setSlot(e, id, "lead:ops");
      await revertLaterThan(e, 229);
      await expect(revertMigration(e, 229)).rejects.toThrow(/typed slots/);
      expect(await index(e)).toBe(true);
      await setSlot(e, id, "role");
      await revertMigration(e, 229);
      expect(await index(e)).toBe(false);
      await expect(setSlot(e, id, "team")).rejects.toThrow();
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(229));
      await setSlot(e, id, "team");
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
