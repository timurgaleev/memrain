/**
 * Migration 251 (the digest beyond Telegram): every Telegram chat that had the
 * digest becomes an active telegram destination of its holder, the delivery
 * rows it already wrote point at it and are still found by chat and message
 * (so buttons on digests sent before keep working), and its down puts the
 * old primary key back.
 * Value: protects=existing Telegram digests and their buttons surviving the upgrade, one recorded send per person,
 * destination and day, members kept to Telegram and their own email, and a clean down and up; fails_when=a chat
 * loses its digest, an old delivery is no longer found by (chat, message), a second row for one destination and day
 * is accepted, a member gets a webhook destination, or the down leaves the table or a Google Chat channel behind;
 * why_new=new table, backfill and a replaced primary key; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import { digestLoopIds } from "../src/core/telegram/actions.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const table = async (e: Engine, name: string) => (await e.query<{ n: number }>(
  `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = $1`, [name])).rows[0]!.n === 1;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 251 (${name})`, () => {
  it("backfills Telegram destinations, keeps old deliveries found by chat and message, and reverts cleanly", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await revertLaterThan(e, 250);
      await e.query(`INSERT INTO members (id) VALUES ('alice')`);
      await e.query(`INSERT INTO telegram_chats (chat_id, state, link_id, approved_at) VALUES (11, 'approved', 'l11', now())`);
      await e.query(`INSERT INTO telegram_chats (chat_id, state, link_id, approved_at, member_id) VALUES (21, 'approved', 'l21', now(), 'alice')`);
      await e.query(`INSERT INTO digest_deliveries (recipient, day, chat_id, state, sent_at, message_id, loop_ids) VALUES ('operator', '2026-12-20', 11, 'sent', now(), 500, '{3,1,2}')`);
      // A chat that is gone keeps its history: its rows get a destination too.
      await e.query(`INSERT INTO digest_deliveries (recipient, day, chat_id, state, sent_at) VALUES ('operator', '2026-12-19', 41, 'sent', now())`);

      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(251));
      expect((await e.query(`SELECT recipient, type, chat_id::text AS chat, state FROM digest_destinations ORDER BY chat_id`)).rows).toEqual([
        { recipient: "operator", type: "telegram", chat: "11", state: "active" },
        { recipient: "member:alice", type: "telegram", chat: "21", state: "active" },
        { recipient: "operator", type: "telegram", chat: "41", state: "active" },
      ]);
      expect((await e.query(`SELECT count(*)::int AS n FROM digest_deliveries WHERE destination_id IS NULL`)).rows).toEqual([{ n: 0 }]);
      expect(await digestLoopIds(e, "11", 500, "operator")).toEqual([3, 1, 2]);

      const dest = Number((await e.query<{ id: number }>(`SELECT id FROM digest_destinations WHERE chat_id = 11`)).rows[0]!.id);
      // One recorded send per destination and day; one per chat and day as before.
      await expect(e.query(`INSERT INTO digest_deliveries (recipient, day, chat_id, destination_id, state) VALUES ('operator', '2026-12-20', NULL, $1, 'sending')`, [dest])).rejects.toThrow();
      await expect(e.query(`INSERT INTO digest_deliveries (recipient, day, chat_id, state) VALUES ('operator', '2026-12-20', 11, 'sending')`)).rejects.toThrow();

      await e.query(`INSERT INTO notification_channels (type, label, url_host, kek_id, nonce, ciphertext) VALUES ('google_chat', 'Chat', 'chat.googleapis.com', 'k', 'n', 'c')`);
      const ch = Number((await e.query<{ id: number }>(`SELECT id FROM notification_channels WHERE type = 'google_chat'`)).rows[0]!.id);
      await e.query(`INSERT INTO digest_destinations (recipient, type, channel_id) VALUES ('operator', 'google_chat', $1)`, [ch]);
      await e.query(`INSERT INTO digest_deliveries (recipient, day, destination_id, state) VALUES ('operator', '2026-12-20', (SELECT id FROM digest_destinations WHERE type = 'google_chat'), 'sending')`);
      // Members: Telegram and their own email only, never an address of their choosing.
      await expect(e.query(`INSERT INTO digest_destinations (recipient, type, channel_id) VALUES ('member:alice', 'google_chat', $1)`, [ch])).rejects.toThrow();
      await expect(e.query(`INSERT INTO digest_destinations (recipient, type, email) VALUES ('member:alice', 'email', 'x@example.com')`)).rejects.toThrow();
      await e.query(`INSERT INTO digest_destinations (recipient, type) VALUES ('member:alice', 'email')`);
      await expect(e.query(`INSERT INTO digest_destinations (recipient, type) VALUES ('operator', 'email')`)).rejects.toThrow();
      await expect(e.query(`INSERT INTO digest_destinations (recipient, type, email) VALUES ('operator', 'email', E'a@b.c\\r\\nBcc: x@y.z')`)).rejects.toThrow();

      await revertLaterThan(e, 250);
      expect(await table(e, "digest_destinations")).toBe(false);
      expect((await e.query(`SELECT type FROM notification_channels WHERE type = 'google_chat'`)).rows).toEqual([]);
      expect((await e.query(`SELECT chat_id::text AS chat, message_id::text AS msg FROM digest_deliveries ORDER BY day`)).rows)
        .toEqual([{ chat: "41", msg: null }, { chat: "11", msg: "500" }]);
      await expect(e.query(`INSERT INTO digest_deliveries (recipient, day, chat_id, state) VALUES ('operator', '2026-12-20', 11, 'sending')`)).rejects.toThrow();
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(251));
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
