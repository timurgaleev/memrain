/**
 * Migration 228: the facts relink receipts table. Its down file drops it,
 * refuses while an applied relink still needs its receipt to be undone, and
 * refuses unless 228 is the latest migration.
 * Value: protects=only well-formed receipts (fr_ id, sha-256 plan hash, a JSON array of moves, applied/undone with
 * its time) are stored and an applied relink keeps its undo record; fails_when=a malformed receipt is accepted, the
 * down drops an applied relink's receipt, or the down leaves the table behind.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const HASH = "a".repeat(64);
const insert = (e: Engine, id: string, hash = HASH, moves = "[]") =>
  e.query(`INSERT INTO fact_relink_receipts (id, plan_hash, moves, actor) VALUES ($1, $2, $3::text::jsonb, 'cli')`, [id, hash, moves]);
const exists = async (e: Engine) => (await e.query<{ t: string | null }>(`SELECT to_regclass('fact_relink_receipts')::text AS t`)).rows[0]!.t !== null;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 228 (${name})`, () => {
  it("adds the receipts table with its checks; its down keeps an applied relink's receipt", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await insert(e, "fr_0123456789abcdef", HASH, `[{"id":1,"from":"people/igor","to":"people/igor-petrov"}]`);
      await expect(insert(e, "relink-1")).rejects.toThrow();
      await expect(insert(e, "fr_0123456789abcde0", "short")).rejects.toThrow();
      await expect(insert(e, "fr_0123456789abcde1", HASH, "{}")).rejects.toThrow();
      await expect(e.query(`UPDATE fact_relink_receipts SET state = 'undone' WHERE id = 'fr_0123456789abcdef'`)).rejects.toThrow();

      await revertLaterThan(e, 228);
      await expect(revertMigration(e, 228)).rejects.toThrow(/undo record/);
      expect(await exists(e)).toBe(true);
      await e.query(`UPDATE fact_relink_receipts SET state = 'undone', undone_at = now() WHERE id = 'fr_0123456789abcdef'`);
      await revertMigration(e, 228);
      expect(await exists(e)).toBe(false);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(228));
      expect(await exists(e)).toBe(true);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
