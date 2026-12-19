/**
 * Migration 242 (worker tokens and receipts): access_tokens takes an expiry
 * and the lookup surface, receipts hold at most 50 slugs, and the down revokes
 * every worker token before it restores the old schema.
 * Value: protects=no worker token survives a downgrade that could no longer expire or narrow it; fails_when=the
 * lookup surface or expiry is refused, an unknown surface is accepted, a receipt holds more than 50 slugs, or the
 * down leaves a worker token live; why_new=new column, check and table; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";

setDefaultTimeout(60_000);

const TOK = `INSERT INTO access_tokens (name, token_hash, scopes, tool_surface, expires_at) VALUES ($1, $2, '{read}', $3, $4)`;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 242 (${name})`, () => {
  it("expiry and lookup surface on tokens, bounded receipts; the down revokes worker tokens", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(TOK, ["worker", "h1", "lookup", new Date(Date.now() + 3600_000)]);
      await e.query(TOK, ["plain", "h2", "full", null]);
      await expect(e.query(TOK, ["bad", "h3", "everything", null])).rejects.toThrow();
      await e.query(`INSERT INTO retrieval_receipts (principal, tool, slugs, result_count, ok) VALUES ('pat:1', 'search', $1::text[], 2, true)`, [["a", "b"]]);
      await expect(e.query(`INSERT INTO retrieval_receipts (principal, tool, slugs, result_count, ok) VALUES ('pat:1', 'search', $1::text[], 51, true)`, [Array.from({ length: 51 }, (_, i) => `s${i}`)])).rejects.toThrow();

      await revertLaterThan(e, 242);
      await revertMigration(e, 242);
      const rows = (await e.query<{ name: string; revoked: boolean; tool_surface: string }>(`SELECT name, revoked_at IS NOT NULL AS revoked, tool_surface FROM access_tokens ORDER BY name`)).rows;
      expect(rows).toEqual([{ name: "plain", revoked: false, tool_surface: "full" }, { name: "worker", revoked: true, tool_surface: "verbs" }]);
      expect((await e.query<{ t: string | null }>(`SELECT to_regclass('retrieval_receipts')::text AS t`)).rows[0]!.t).toBeNull();
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(242));
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
