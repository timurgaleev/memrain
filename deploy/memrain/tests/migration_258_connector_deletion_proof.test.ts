/**
 * Migration 258 (how a waiting deletion is settled): old rows read as not
 * asked about yet, the values are bounded, and the down leaves a kept item
 * live, so that no later confirmation deletes what a person kept.
 * Value: protects=a clean up, down and up again, and a person's Keep across a rollback; fails_when=the down leaves a
 * kept row waiting or a column behind, or the up is not repeatable; why_new=new columns; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import { registerSource } from "../src/core/sources.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const ACCOUNT = "6d2f0c1a-3b4e-4f5a-8b6c-7d8e9f0a1b2c";
const columns = async (e: Engine) => (await e.query<{ n: number }>(
  `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'connector_items' AND column_name IN ('deletion_evidence', 'proof_state', 'proof_tries')`)).rows[0]!.n;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 258 (${name})`, () => {
  it("adds the bounded columns, keeps a kept item live on the way down, and goes up again", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: "conn", kind: "other", pathPrefix: "conn/" });
      await e.query(`INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label) VALUES ($1, 'conn', 'test', 'admin:operator', 'owner@example.test')`, [ACCOUNT]);
      await e.query(
        `INSERT INTO connector_items (account_id, external_id, page_slug, held_reason, deleted_upstream_at)
         SELECT $1, id, 'conn/' || id, 'mass_delete', now() FROM unnest('{kept,waiting}'::text[]) id`, [ACCOUNT]);
      const rows = async (cols: string) => (await e.query(`SELECT external_id, held_reason, deleted_upstream_at IS NULL AS live${cols} FROM connector_items ORDER BY external_id`)).rows;
      const proof = ", deletion_evidence, proof_state, proof_tries";
      expect((await rows(proof))[1]).toEqual({ external_id: "waiting", held_reason: "mass_delete", live: false, deletion_evidence: null, proof_state: null, proof_tries: 0 });
      await expect(e.query(`UPDATE connector_items SET deletion_evidence = 'maybe'`)).rejects.toThrow();
      await expect(e.query(`UPDATE connector_items SET proof_state = 'gone'`)).rejects.toThrow();
      await e.query(`UPDATE connector_items SET proof_state = 'kept' WHERE external_id = 'kept'`);

      await revertLaterThan(e, 258);
      await revertMigration(e, 258);
      expect(await columns(e)).toBe(0);
      expect(await rows("")).toEqual([
        { external_id: "kept", held_reason: null, live: true },
        { external_id: "waiting", held_reason: "mass_delete", live: false },
      ]);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(258));
      expect(await columns(e)).toBe(3);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
