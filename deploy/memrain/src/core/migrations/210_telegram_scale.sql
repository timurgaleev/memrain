-- 210_telegram_scale.sql — Telegram on a team brain.
--
-- telegram_send_leases: one row per Telegram send in flight, taken in a
-- short transaction that checks the chat is still on the linking the reply
-- was written for (core/telegram/store.ts). No connection is held while
-- Telegram answers. A /start or a confirmation for a chat with a live lease
-- from another linking waits for it to end, so a reply never reaches the
-- chat's next holder. A lease ends when Telegram answers definitely; after a
-- timeout, a network error or a crash it runs out ten minutes later, since
-- Telegram may still deliver, and the maintenance cycle deletes it.
--
-- The cycle also purges unconfirmed chats past their confirm time and link
-- codes older than a day in bounded batches, instead of every request doing
-- it; the two partial and plain indexes keep those purges off whole-table scans.

CREATE TABLE IF NOT EXISTS telegram_send_leases (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chat_id    BIGINT NOT NULL,
  link_id    TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS telegram_send_leases_chat_idx ON telegram_send_leases (chat_id, expires_at);
CREATE INDEX IF NOT EXISTS telegram_chats_unconfirmed_expiry_idx ON telegram_chats (confirm_expires_at) WHERE state = 'unconfirmed';
CREATE INDEX IF NOT EXISTS telegram_link_codes_created_idx ON telegram_link_codes (created_at);

-- A reply Telegram rate limited for longer than a worker should sleep waits
-- here, with the send lease that holds the chat for it, until its job runs
-- again; both are cleared once it is sent or dropped.
ALTER TABLE telegram_updates ADD COLUMN IF NOT EXISTS pending_reply TEXT;
ALTER TABLE telegram_updates ADD COLUMN IF NOT EXISTS pending_lease BIGINT;
