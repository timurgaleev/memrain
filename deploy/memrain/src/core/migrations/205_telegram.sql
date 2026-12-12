-- 205_telegram.sql — the Telegram channel: an Ask bot and notification delivery.
--
-- telegram_bot is a single row: the bot token sealed by the connector vault
-- (core/connectors/vault.ts, AES-256-GCM under the KEK; the key never reaches
-- the database), the on/off and notification switches, and while connected
-- the SHA-256 of the webhook path token and of the `secret_token` Telegram
-- echoes in X-Telegram-Bot-Api-Secret-Token. Neither is stored in the clear
-- (core/telegram/store.ts).
--
-- telegram_chats holds the chats that asked (/start) and the ones the owner
-- approved. A pending request expires; only an approved chat is answered.
-- The label is the sender's @username or first name, so the owner can tell
-- requests apart; nothing else about the sender is kept. A token for another
-- bot, or forgetting the bot, clears them.
--
-- telegram_updates dedupes Telegram's at-least-once delivery on update_id.
-- It records ids and states only, never message text.
--
-- notifications gains a Telegram delivery state of its own, next to the
-- webhook one, so each channel retries and fails on its own.

CREATE TABLE IF NOT EXISTS telegram_bot (
  id               SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  token_kek_id     TEXT NOT NULL,
  token_nonce      TEXT NOT NULL,
  token_ciphertext TEXT NOT NULL,
  -- The numeric id before the colon of the token: public, and how a new token
  -- for another bot is told apart from a new token for the same one.
  bot_id           BIGINT NOT NULL,
  bot_username     TEXT CHECK (bot_username IS NULL OR bot_username ~ '^[A-Za-z0-9_]{1,64}$'),
  enabled          BOOLEAN NOT NULL DEFAULT false,
  notify           BOOLEAN NOT NULL DEFAULT false,
  path_hash        TEXT UNIQUE CHECK (path_hash IS NULL OR path_hash ~ '^[0-9a-f]{64}$'),
  secret_hash      TEXT CHECK (secret_hash IS NULL OR secret_hash ~ '^[0-9a-f]{64}$'),
  connected_at     TIMESTAMPTZ,
  last_update_at   TIMESTAMPTZ,
  last_error       TEXT CHECK (last_error IS NULL OR last_error ~ '^[a-z0-9_]{1,40}$'),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((path_hash IS NULL) = (secret_hash IS NULL) AND (path_hash IS NULL) = (connected_at IS NULL))
);

CREATE TABLE IF NOT EXISTS telegram_chats (
  chat_id         BIGINT PRIMARY KEY,
  state           TEXT NOT NULL CHECK (state IN ('pending', 'approved')),
  label           TEXT NOT NULL DEFAULT '' CHECK (length(label) <= 64),
  requested_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ,
  approved_at     TIMESTAMPTZ,
  thread_id       TEXT,
  last_message_at TIMESTAMPTZ,
  CHECK ((state = 'pending') = (expires_at IS NOT NULL)),
  CHECK ((state = 'approved') = (approved_at IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS telegram_updates (
  update_id   BIGINT PRIMARY KEY CHECK (update_id >= 0),
  state       TEXT NOT NULL DEFAULT 'received'
              CHECK (state IN ('received', 'queued', 'answering', 'answered', 'failed', 'dropped')),
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS telegram_updates_received_idx ON telegram_updates (received_at);

ALTER TABLE notifications
  ADD COLUMN IF NOT EXISTS telegram_state TEXT NOT NULL DEFAULT 'off'
    CHECK (telegram_state IN ('off', 'pending', 'delivered', 'failed', 'cancelled')),
  ADD COLUMN IF NOT EXISTS telegram_attempts INTEGER NOT NULL DEFAULT 0 CHECK (telegram_attempts >= 0),
  ADD COLUMN IF NOT EXISTS telegram_next_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS telegram_lease_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS telegram_delivered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS telegram_error TEXT
    CHECK (telegram_error IS NULL OR telegram_error ~ '^[a-z0-9_]{1,40}$');
CREATE INDEX IF NOT EXISTS notifications_telegram_due_idx ON notifications (telegram_next_at)
  WHERE telegram_state = 'pending';
