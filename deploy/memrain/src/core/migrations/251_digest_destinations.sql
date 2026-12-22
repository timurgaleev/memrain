-- 251_digest_destinations.sql — the morning digest beyond Telegram.
--
-- digest_destinations: where one person's digest goes (core/digest/destinations.ts).
--   recipient   `operator` or `member:<id>`, as in digest_deliveries.
--   type        telegram | slack | teams | google_chat | email.
--   chat_id     telegram: the Telegram chat.
--   channel_id  slack, teams, google_chat: the owner's notification channel,
--               whose URL stays sealed there; removing the channel removes
--               the destination and its delivery records.
--   email       email for the owner: the address, as members.email keeps a
--               member's. A member's email destination has none: it always
--               goes to the member's own address (members.email).
--   state       active (sent to), paused (switched off, or stopped by an
--               unsubscribe or bounces) or failing (permanent errors in a row).
-- Members have Telegram and their own email only; webhook channels are the
-- owner's (checked here and in the code).
--
-- Every approved Telegram chat becomes a telegram destination of its holder,
-- active, as is every chat a delivery record names, so the digest keeps going
-- where it went; a chat approved later is added by the next digest run.
--
-- digest_deliveries.destination_id: the destination a delivery went to. A
-- person gets one recorded send per destination and local day (unique
-- recipient, day, destination_id); Telegram rows keep chat_id and message_id,
-- so buttons and replies still find their digest by chat and message.
-- chat_id is empty for the other types; (recipient, day, chat_id) stays unique,
-- and the row's primary key is a new serial id.
-- digest_deliveries.item_refs: one random reference per numbered item, in
-- loop_ids order, for the item links outside Telegram. A reference is a
-- pointer only: the item page needs the person's own session.
--
-- notification_channels.type gains google_chat (sealed URL like Slack and Teams).
--
-- Changes: one new table, three new columns with defaults, the delivery
-- primary key replaced by a serial id and two unique indexes (same uniqueness
-- for existing rows), two widened checks. No existing row changes except the backfilled destination_id.

CREATE TABLE IF NOT EXISTS digest_destinations (
  id          BIGSERIAL PRIMARY KEY,
  recipient   TEXT NOT NULL CHECK (recipient = 'operator' OR recipient ~ '^member:.+$'),
  type        TEXT NOT NULL CHECK (type IN ('telegram', 'slack', 'teams', 'google_chat', 'email')),
  chat_id     BIGINT,
  channel_id  BIGINT REFERENCES notification_channels(id) ON DELETE CASCADE,
  email       TEXT CHECK (email IS NULL OR (length(email) <= 254 AND email ~ '^[^@[:space:]<>",;]+@[^@[:space:]<>",;]+$')),
  state       TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'paused', 'failing')),
  failures    INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
  last_error  TEXT CHECK (last_error IS NULL OR last_error ~ '^[a-z0-9_]{1,40}$'),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((type = 'telegram') = (chat_id IS NOT NULL)),
  CHECK ((type IN ('slack', 'teams', 'google_chat')) = (channel_id IS NOT NULL)),
  CHECK (type = 'email' OR email IS NULL),
  CHECK (recipient = 'operator' OR (type IN ('telegram', 'email') AND email IS NULL)),
  CHECK (recipient <> 'operator' OR type <> 'email' OR email IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS digest_destinations_chat_idx ON digest_destinations (recipient, chat_id) WHERE chat_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS digest_destinations_channel_idx ON digest_destinations (recipient, channel_id) WHERE channel_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS digest_destinations_email_idx ON digest_destinations (recipient, lower(COALESCE(email, ''))) WHERE type = 'email';

INSERT INTO digest_destinations (recipient, type, chat_id)
SELECT CASE WHEN c.member_id IS NULL THEN 'operator' ELSE 'member:' || c.member_id END, 'telegram', c.chat_id
  FROM telegram_chats c WHERE c.state = 'approved'
ON CONFLICT DO NOTHING;
INSERT INTO digest_destinations (recipient, type, chat_id)
SELECT DISTINCT d.recipient, 'telegram', d.chat_id FROM digest_deliveries d
ON CONFLICT DO NOTHING;

ALTER TABLE digest_deliveries ADD COLUMN IF NOT EXISTS destination_id BIGINT REFERENCES digest_destinations(id) ON DELETE CASCADE;
ALTER TABLE digest_deliveries ADD COLUMN IF NOT EXISTS item_refs TEXT[] NOT NULL DEFAULT '{}';
UPDATE digest_deliveries d SET destination_id = t.id
  FROM digest_destinations t
 WHERE d.destination_id IS NULL AND t.type = 'telegram' AND t.recipient = d.recipient AND t.chat_id = d.chat_id;
-- The old key goes only while the new id is not there yet, so a second run keeps the new one.
DO $m$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'digest_deliveries' AND column_name = 'id') THEN
    ALTER TABLE digest_deliveries DROP CONSTRAINT IF EXISTS digest_deliveries_pkey;
  END IF;
END
$m$;
ALTER TABLE digest_deliveries ALTER COLUMN chat_id DROP NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS digest_deliveries_chat_day_idx ON digest_deliveries (recipient, day, chat_id);
CREATE UNIQUE INDEX IF NOT EXISTS digest_deliveries_destination_idx ON digest_deliveries (recipient, day, destination_id);
ALTER TABLE digest_deliveries ADD COLUMN IF NOT EXISTS id BIGSERIAL PRIMARY KEY;

ALTER TABLE notification_channels DROP CONSTRAINT IF EXISTS notification_channels_type_check;
ALTER TABLE notification_channels ADD CONSTRAINT notification_channels_type_check
  CHECK (type IN ('webhook', 'telegram', 'slack', 'teams', 'google_chat'));
ALTER TABLE notification_channels DROP CONSTRAINT IF EXISTS notification_channels_check;
ALTER TABLE notification_channels ADD CONSTRAINT notification_channels_check
  CHECK ((type IN ('slack', 'teams', 'google_chat')) = (ciphertext IS NOT NULL));
