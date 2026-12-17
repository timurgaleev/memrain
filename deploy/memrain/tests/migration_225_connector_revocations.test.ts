/**
 * Migration 225: the connector revocation queue and the provider_access_open
 * notification kind. Its down refuses while a revoke is pending (the sealed
 * token would be lost, never revoked), and otherwise drops both.
 */
import { describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { discoverMigrations, revertMigration, runMigrations } from "../src/core/migrate.ts";

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 225 (${name})`, () => {
  // Value: protects=a pending sealed token is never dropped by a down migration, and the queue's rules hold;
  // fails_when=the down loses a token still owed a revoke, or a row keeps a token past pending; why_new=migration 225
  it("keeps a token only while pending, and its down refuses while one is", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      expect(Math.max(...discoverMigrations().map((m) => m.id))).toBe(227);
      const row = (state: string, sealed: boolean, decision = "revoke", manual: string | null = null) => e.query(
        `INSERT INTO connector_revocations (account_id, provider, decision, manual_reason, reason, state, kek_id, nonce, ciphertext)
         VALUES (gen_random_uuid(), 'google', $1, $2, 'app_switched', $3, $4, $4, $4)`,
        [decision, manual, state, sealed ? "x" : null]);
      await expect(row("done", true)).rejects.toThrow();
      await expect(row("pending", false)).rejects.toThrow();
      await expect(row("pending", true, "manual", "no_revoke_api")).rejects.toThrow();
      await expect(row("manual", false, "manual", null)).rejects.toThrow();
      await row("manual", false, "manual", "no_revoke_api");
      await row("pending", true);
      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await expect(revertMigration(e, 225)).rejects.toThrow(/pending/);
      await e.query(`UPDATE connector_revocations SET state = 'done', kek_id = NULL, nonce = NULL, ciphertext = NULL WHERE state = 'pending'`);
      await revertMigration(e, 225);
      expect((await e.query(`SELECT to_regclass('connector_revocations') AS t`)).rows).toEqual([{ t: null }]);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual([225, 226, 227]);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
