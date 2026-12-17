import { describe, expect, it } from "bun:test";
import { runMigrationsSwitched } from "./helpers/collections.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { discoverMigrations, revertMigration, runMigrations } from "../src/core/migrate.ts";

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 210 (${name})`, () => {
  // Value: protects=the send leases table and the purge indexes arriving and leaving cleanly with 210;
  // fails_when=a send cannot record its lease, the cycle's purge scans whole tables, or the down file leaves the
  // table or an index behind so 210 cannot apply again.
  it("adds the send leases and the purge indexes, and reverts and reapplies", async () => {
    const db = await open();
    const e = db.storage.engine();
    const indexes = async () => (await e.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE indexname IN ('telegram_send_leases_chat_idx', 'telegram_chats_unconfirmed_expiry_idx', 'telegram_link_codes_created_idx') ORDER BY indexname`,
    )).rows.map((r) => r.indexname);
    try {
      expect(Math.max(...discoverMigrations().map((m) => m.id))).toBe(227);
      expect(await indexes()).toEqual(["telegram_chats_unconfirmed_expiry_idx", "telegram_link_codes_created_idx", "telegram_send_leases_chat_idx"]);
      const lease = await e.query<{ id: string }>(
        `INSERT INTO telegram_send_leases (chat_id, link_id, expires_at) VALUES (11, 'l11', now() + interval '30 seconds') RETURNING id::text AS id`,
      );
      expect(lease.rows[0]!.id).toMatch(/^\d+$/);
      await expect(e.query(`INSERT INTO telegram_send_leases (chat_id, link_id, expires_at) VALUES (11, NULL, now())`)).rejects.toThrow();
      expect((await e.query(`SELECT pending_reply, pending_lease FROM telegram_updates`)).rows).toEqual([]);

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
      await revertMigration(e, 211);

      await revertMigration(e, 210);
      await expect(e.query(`SELECT 1 FROM telegram_send_leases`)).rejects.toThrow();
      await expect(e.query(`SELECT pending_reply, pending_lease FROM telegram_updates`)).rejects.toThrow();
      expect(await indexes()).toEqual([]);
      expect((await runMigrationsSwitched(e)).applied.map((m) => m.id)).toEqual([210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227]);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally { await db.close(); }
  });
});
