import { describe, expect, it } from "bun:test";
import { runMigrationsSwitched, asSwitchedByTest } from "./helpers/collections.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { discoverMigrations, revertMigration, runMigrations } from "../src/core/migrate.ts";
import { registerSource } from "../src/core/sources.ts";
import { addMember } from "../src/core/members.ts";

const OPS = { actor: "ops", via: "cli" } as const;
const H = (c: string) => c.repeat(64);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 212 (${name})`, () => {
  // Value: protects=the owner's VoiceNotes URL made before 212 working unchanged after it (same row, same hash, same
  // overlap), each person holding at most one URL per integration, and 212 reverting and reapplying cleanly;
  // fails_when=the migration rewrites or drops the owner's row, lets a second owner or member row in, accepts an
  // owner_key that does not match member_id, or the down file leaves a column or the composite key behind.
  it("keeps the owner's URL row as it was, keys rows by person, and reverts and reapplies", async () => {
    const db = await open();
    const e = db.storage.engine();
    const row = async () => (await e.query<Record<string, unknown>>(
      `SELECT integration, source_id, token_hash, previous_hash, previous_expires_at::text AS previous_expires_at, created_at::text AS created_at,
              rotated_at::text AS rotated_at, last_used_at::text AS last_used_at, revoked_at::text AS revoked_at
         FROM webhook_tokens WHERE integration = 'voicenotes' AND token_hash = $1`, [H("a")],
    )).rows[0];
    const pk = async () => (await e.query<{ col: string }>(
      `SELECT a.attname AS col FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        WHERE c.conrelid = 'webhook_tokens'::regclass AND c.contype = 'p' ORDER BY array_position(c.conkey, a.attnum)`,
    )).rows.map((r) => r.col);
    try {
      expect(Math.max(...discoverMigrations().map((m) => m.id))).toBe(227);
      await registerSource(e, { id: "notes", kind: "vault", pathPrefix: "/notes" });
      await registerSource(e, { id: "person-alice", kind: "other", pathPrefix: "/person-alice" });
      await addMember(e, "alice", { personalSource: "person-alice" }, OPS);

      await asSwitchedByTest(e);

      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      await revertMigration(e, 223);
      await revertMigration(e, 222);
      await revertMigration(e, 221);

      await revertMigration(e, 220);
      await revertMigration(e, 219);
      await revertMigration(e, 218);

      await revertMigration(e, 217);
      await revertMigration(e, 216);
      await revertMigration(e, 215);
      await revertMigration(e, 214);
      await revertMigration(e, 213);
      await revertMigration(e, 212);
      await e.query(
        `INSERT INTO webhook_tokens (integration, source_id, token_hash, previous_hash, previous_expires_at, rotated_at, last_used_at)
         VALUES ('voicenotes', 'notes', $1, $2, now() + interval '30 minutes', now(), now())`, [H("a"), H("b")]);
      const before = await row();
      expect((await runMigrationsSwitched(e)).applied.map((m) => m.id)).toEqual([212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227]);
      expect(await row()).toEqual(before!);
      expect((await e.query(`SELECT owner_key, member_id FROM webhook_tokens`)).rows).toEqual([{ owner_key: "operator", member_id: null }]);
      expect(await pk()).toEqual(["integration", "owner_key"]);

      // One row per person and integration; the key always names the member the row holds.
      await expect(e.query(`INSERT INTO webhook_tokens (integration, source_id, token_hash) VALUES ('voicenotes', 'notes', $1)`, [H("c")])).rejects.toThrow();
      await e.query(`INSERT INTO webhook_tokens (integration, source_id, token_hash, member_id, owner_key) VALUES ('voicenotes', 'person-alice', $1, 'alice', 'member:alice')`, [H("c")]);
      await expect(e.query(`INSERT INTO webhook_tokens (integration, source_id, token_hash, member_id, owner_key) VALUES ('voicenotes', 'person-alice', $1, 'alice', 'member:alice')`, [H("d")])).rejects.toThrow();
      await expect(e.query(`INSERT INTO webhook_tokens (integration, source_id, token_hash, member_id, owner_key) VALUES ('voicenotes', 'person-alice', $1, 'alice', 'operator')`, [H("d")])).rejects.toThrow();
      await expect(e.query(`INSERT INTO webhook_tokens (integration, source_id, token_hash, owner_key) VALUES ('voicenotes', 'notes', $1, 'member:alice')`, [H("d")])).rejects.toThrow();
      await expect(e.query(`INSERT INTO webhook_tokens (integration, source_id, token_hash, member_id, owner_key) VALUES ('voicenotes', 'person-alice', $1, 'nobody', 'member:nobody')`, [H("d")])).rejects.toThrow();

      // A forward run over an already migrated table changes nothing.
      expect((await runMigrations(e)).applied).toEqual([]);

      // Back to one row per integration: the members' URLs go, the owner's stays as it was.
      await asSwitchedByTest(e);
      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      await revertMigration(e, 223);
      await revertMigration(e, 222);
      await revertMigration(e, 221);
      await revertMigration(e, 220);
      await revertMigration(e, 219);
      await revertMigration(e, 218);
      await revertMigration(e, 217);
      await revertMigration(e, 216);
      await revertMigration(e, 215);
      await revertMigration(e, 214);
      await revertMigration(e, 213);
      await revertMigration(e, 212);
      expect(await row()).toEqual(before!);
      expect((await e.query(`SELECT count(*)::int AS n FROM webhook_tokens`)).rows).toEqual([{ n: 1 }]);
      await expect(e.query(`SELECT owner_key FROM webhook_tokens`)).rejects.toThrow();
      await expect(e.query(`SELECT member_id FROM webhook_tokens`)).rejects.toThrow();
      expect(await pk()).toEqual(["integration"]);
      expect((await runMigrationsSwitched(e)).applied.map((m) => m.id)).toEqual([212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227]);
      expect(await row()).toEqual(before!);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally { await db.close(); }
  });
});
