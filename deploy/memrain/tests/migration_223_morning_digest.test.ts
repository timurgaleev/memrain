/**
 * Migration 223: the morning digest's switches (members.digest_opt_in off,
 * telegram_bot.owner_digest on) and its delivery record. Its down file drops
 * all three and refuses unless 223 is the latest migration.
 * Value: protects=a member being off and the owner on by default, one delivery row per person, day and chat with
 * its sent time exactly when sent, and a clean down and up; fails_when=a member defaults to on, a second row for the
 * same chat and day is accepted, a sent row has no time, or the down leaves a column or table behind.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { discoverMigrations, revertMigration, runMigrations } from "../src/core/migrate.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const column = async (e: Engine, table: string, col: string) => (await e.query<{ n: number }>(
  `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = $1 AND column_name = $2`, [table, col])).rows[0]!.n === 1;
const table = async (e: Engine, name: string) => (await e.query<{ n: number }>(
  `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = $1`, [name])).rows[0]!.n === 1;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 223 (${name})`, () => {
  it("adds the digest switches and delivery record; its down removes them", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      expect(Math.max(...discoverMigrations().map((m) => m.id))).toBe(227);
      await e.query(`INSERT INTO members (id) VALUES ('alice')`);
      expect((await e.query(`SELECT digest_opt_in FROM members WHERE id = 'alice'`)).rows).toEqual([{ digest_opt_in: false }]);
      await e.query(`INSERT INTO telegram_bot (id, token_kek_id, token_nonce, token_ciphertext, bot_id) VALUES (1, 'k', 'n', 'c', 1)`);
      expect((await e.query(`SELECT owner_digest FROM telegram_bot`)).rows).toEqual([{ owner_digest: true }]);

      const row = (recipient: string, chat: number, state: string, sent: string | null) => e.query(
        `INSERT INTO digest_deliveries (recipient, day, chat_id, state, sent_at) VALUES ($1, '2026-12-11', $2, $3, $4)`, [recipient, chat, state, sent]);
      await row("operator", 11, "sending", null);
      await row("member:alice", 21, "sent", "2026-12-11T06:00:00Z");
      await expect(row("operator", 11, "sent", "2026-12-11T06:00:00Z")).rejects.toThrow();
      await expect(row("member:alice", 22, "sent", null)).rejects.toThrow();
      await expect(row("operator", 12, "sending", "2026-12-11T06:00:00Z")).rejects.toThrow();
      await expect(row("alice", 23, "sending", null)).rejects.toThrow();
      await expect(row("operator", 24, "queued", null)).rejects.toThrow();

      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      await revertMigration(e, 223);
      expect(await table(e, "digest_deliveries")).toBe(false);
      expect(await column(e, "members", "digest_opt_in")).toBe(false);
      expect(await column(e, "telegram_bot", "owner_digest")).toBe(false);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual([223, 224, 225, 226, 227]);
      expect(await table(e, "digest_deliveries")).toBe(true);
      expect((await e.query(`SELECT digest_opt_in FROM members WHERE id = 'alice'`)).rows).toEqual([{ digest_opt_in: false }]);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
