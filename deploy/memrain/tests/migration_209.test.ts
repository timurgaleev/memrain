import { describe, expect, it } from "bun:test";
import { runMigrationsSwitched } from "./helpers/collections.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { discoverMigrations, revertMigration, runMigrations } from "../src/core/migrate.ts";
import { approvedChatIds, telegramNotifyOn } from "../src/core/telegram/store.ts";

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 209 (${name})`, () => {
  // Value: protects=every chat approved before people linked their own chats being held back until the owner confirms
  // it again, pending /start requests dropped, the threads left where they are, and 209 reverting and reapplying;
  // fails_when=a legacy approved chat (possibly a member's) keeps getting answers or notifications as the owner, a
  // thread is moved or lost, a rollback loses the owner's live chat or keeps one someone else linked, the label
  // length check is lost, or the down file leaves a column or table behind.
  it("turns legacy approved chats into the owner's unconfirmed chats and drops pending requests", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      expect(Math.max(...discoverMigrations().map((m) => m.id))).toBe(227);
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
      await revertMigration(e, 209);
      await expect(e.query(`SELECT 1 FROM telegram_link_codes`)).rejects.toThrow();
      await e.query(`INSERT INTO chat_threads (id, owner_key, source_id, title) VALUES ('00000000-0000-4000-8000-00000000000a', 'operator', 'default', 'one'), ('00000000-0000-4000-8000-00000000000b', 'operator', 'default', 'two')`);
      await e.query(`INSERT INTO telegram_chats (chat_id, state, label, approved_at, thread_id) VALUES (11, 'approved', '@me', now(), '00000000-0000-4000-8000-00000000000a'), (12, 'approved', '@other', now(), '00000000-0000-4000-8000-00000000000b')`);
      await e.query(`INSERT INTO telegram_chats (chat_id, state, label, expires_at) VALUES (13, 'pending', '@stranger', now() + interval '1 hour')`);

      expect((await runMigrationsSwitched(e)).applied.map((m) => m.id)).toEqual([209, 210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227]);
      const rows = (await e.query<Record<string, unknown>>(
        `SELECT chat_id::text AS chat_id, state, member_id, confirm_expires_at, approved_at, thread_id FROM telegram_chats ORDER BY chat_id`)).rows;
      expect(rows).toEqual([
        { chat_id: "11", state: "unconfirmed", member_id: null, confirm_expires_at: null, approved_at: null, thread_id: "00000000-0000-4000-8000-00000000000a" },
        { chat_id: "12", state: "unconfirmed", member_id: null, confirm_expires_at: null, approved_at: null, thread_id: "00000000-0000-4000-8000-00000000000b" },
      ]);
      // Each legacy chat gets its own link id and no check number: only the owner confirms it, in the admin.
      const links = (await e.query<{ link_id: string; check_hash: string | null }>(`SELECT link_id, check_hash FROM telegram_chats ORDER BY chat_id`)).rows;
      expect(links.every((l) => /^[0-9a-f]{32}$/.test(l.link_id) && l.check_hash === null)).toBe(true);
      expect(new Set(links.map((l) => l.link_id)).size).toBe(2);
      await expect(e.query(`INSERT INTO telegram_chats (chat_id, state, label, link_id) VALUES (15, 'unconfirmed', $1, 'x')`, ["l".repeat(65)])).rejects.toThrow();
      expect((await e.query(`SELECT id, owner_key FROM chat_threads WHERE id IN ('00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-00000000000b') ORDER BY id`)).rows)
        .toEqual([{ id: "00000000-0000-4000-8000-00000000000a", owner_key: "operator" }, { id: "00000000-0000-4000-8000-00000000000b", owner_key: "operator" }]);
      expect(await approvedChatIds(e)).toEqual([]);
      await e.query(`INSERT INTO telegram_bot (id, token_kek_id, token_nonce, token_ciphertext, bot_id, notify, path_hash, secret_hash, connected_at)
                     VALUES (1, 'k', 'n', 'c', 1, true, $1, $1, now())`, ["a".repeat(64)]);
      expect(await telegramNotifyOn(e, { MEMRAIN_CONNECTOR_KEK: Buffer.alloc(32, 1).toString("base64") })).toBe(false);
      await expect(e.query(`INSERT INTO telegram_chats (chat_id, state, label, link_id) VALUES (14, 'pending', 'x', 'x14')`)).rejects.toThrow();
      await expect(e.query(`INSERT INTO telegram_link_codes (code_hash, expires_at) VALUES ('nothex', now())`)).rejects.toThrow();
      await e.query(`INSERT INTO telegram_link_codes (code_hash, expires_at) VALUES ($1, now())`, ["b".repeat(64)]);
      // A chat linked after 209 and not confirmed, and a member's chat: a rollback drops both.
      await e.query(`INSERT INTO members (id) VALUES ('m1')`);
      await e.query(`INSERT INTO telegram_chats (chat_id, state, label, link_id, check_hash, confirm_expires_at) VALUES (16, 'unconfirmed', '@new', 'n16', $1, now() + interval '5 minutes')`, ["c".repeat(64)]);
      await e.query(`INSERT INTO telegram_chats (chat_id, state, label, link_id, member_id, approved_at) VALUES (17, 'approved', '@m1', 'n17', 'm1', now())`);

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
      await revertMigration(e, 209);
      await expect(e.query(`SELECT member_id FROM telegram_chats`)).rejects.toThrow();
      await expect(e.query(`SELECT 1 FROM telegram_link_codes`)).rejects.toThrow();
      // The owner's legacy chats go back to approved with their threads; the rest are dropped.
      expect((await e.query(`SELECT chat_id::text AS chat_id, state, thread_id IS NOT NULL AS threaded FROM telegram_chats ORDER BY chat_id`)).rows).toEqual([
        { chat_id: "11", state: "approved", threaded: true },
        { chat_id: "12", state: "approved", threaded: true },
      ]);
      expect((await e.query(`SELECT count(*)::int AS n FROM telegram_chats WHERE approved_at IS NULL`)).rows).toEqual([{ n: 0 }]);
      await expect(e.query(`INSERT INTO telegram_chats (chat_id, state, label, approved_at) VALUES (18, 'approved', $1, now())`, ["l".repeat(65)])).rejects.toThrow();
      expect((await runMigrationsSwitched(e)).applied.map((m) => m.id)).toEqual([209, 210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227]);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally { await db.close(); }
  });
});
