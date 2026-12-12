-- 207_health_alerts.sql — health alerts and selectable notification channels.
--
-- notifications gains five kinds found by health checks
-- (core/notifications/health.ts): VoiceNotes ingest failing, a connector
-- account that stopped syncing, the Telegram webhook lost, many jobs failing
-- at once, and the server's disk running out of space. A notification also counts its incidents: `generation`
-- is 1 when it opens and grows by one each time it reopens.
--
-- notification_channels lists where notifications go. The signed webhook and
-- Telegram are one row each, configured where they always were (the
-- environment, the Telegram card); Slack and Teams rows hold the incoming
-- webhook URL sealed by the connector vault (AES-256-GCM under the KEK, bound
-- to the row by its AAD), never in the clear. `url_host` is the URL's host
-- only, for display. `kinds` narrows a channel to the health kinds;
-- `recovery` also sends a message when the problem goes away. `baselined_at`
-- is set by the first reconcile that sees the channel: what is open at that
-- moment is recorded for it as baseline and not sent, so adding a channel
-- does not page every problem that was already there. The health checks'
-- first run is baselined the same way (config key
-- notifications.health_baselined_at).
--
-- notification_deliveries replaces the per-channel columns on notifications:
-- one row per notification, channel, incident generation and event (the
-- alert, or the recovery message), with its own state, attempts, due time,
-- lease and a short error code, never a response body. The webhook and
-- Telegram states move here unchanged, pending deliveries included. The job
-- indexes the health checks read through are migration 206, built apart so no
-- lock on notifications is held while they are.

ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN (
      'needs_reconnect', 'deletions_held', 'items_held', 'spend_path_paused', 'daemon_auto_paused',
      'write_gate_hold', 'oauth_client_rejected',
      'webhook_failing', 'connector_stalled', 'telegram_webhook_lost', 'jobs_failing', 'disk_low'));
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1);

CREATE TABLE IF NOT EXISTS notification_channels (
  id         BIGSERIAL PRIMARY KEY,
  type       TEXT NOT NULL CHECK (type IN ('webhook', 'telegram', 'slack', 'teams')),
  label      TEXT NOT NULL DEFAULT '' CHECK (length(label) <= 64),
  kinds      TEXT NOT NULL DEFAULT 'all' CHECK (kinds IN ('all', 'health')),
  recovery   BOOLEAN NOT NULL DEFAULT true,
  url_host   TEXT CHECK (url_host IS NULL OR url_host ~ '^[a-z0-9.-]{1,253}$'),
  kek_id     TEXT,
  nonce      TEXT,
  ciphertext TEXT,
  baselined_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((type IN ('slack', 'teams')) = (ciphertext IS NOT NULL)),
  CHECK ((ciphertext IS NULL) = (kek_id IS NULL) AND (ciphertext IS NULL) = (nonce IS NULL)
         AND (ciphertext IS NULL) = (url_host IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS notification_channels_builtin_idx ON notification_channels (type)
  WHERE type IN ('webhook', 'telegram');
-- A webhook receiver dedupes on the notification id, so it gets no recovery
-- message unless the owner asks for one.
-- The built-in channels already have their states; they need no baseline.
INSERT INTO notification_channels (type, label, recovery, baselined_at) VALUES ('webhook', 'Signed webhook', false, now())
  ON CONFLICT DO NOTHING;
INSERT INTO notification_channels (type, label, recovery, baselined_at) VALUES ('telegram', 'Telegram', true, now())
  ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS notification_deliveries (
  notification_id BIGINT NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  channel_id      BIGINT NOT NULL REFERENCES notification_channels(id) ON DELETE CASCADE,
  generation      INTEGER NOT NULL CHECK (generation >= 1),
  event           TEXT NOT NULL CHECK (event IN ('alert', 'recovery')),
  state           TEXT NOT NULL CHECK (state IN ('pending', 'delivered', 'failed', 'cancelled')),
  attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_at         TIMESTAMPTZ,
  lease_until     TIMESTAMPTZ,
  delivered_at    TIMESTAMPTZ,
  error           TEXT CHECK (error IS NULL OR error ~ '^[a-z0-9_]{1,40}$'),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (notification_id, channel_id, generation, event),
  CHECK ((state = 'pending') = (next_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS notification_deliveries_due_idx ON notification_deliveries (channel_id, next_at)
  WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS notification_deliveries_channel_idx ON notification_deliveries (channel_id);

-- The states kept on notifications move to the delivery table as the first
-- incident's alert. 'off' was "never queued": no row.
DO $move$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_name = 'notifications' AND column_name = 'webhook_state') THEN
    INSERT INTO notification_deliveries
      (notification_id, channel_id, generation, event, state, attempts, next_at, lease_until, delivered_at, error, created_at)
    SELECT n.id, c.id, 1, 'alert', n.webhook_state, n.webhook_attempts,
           CASE WHEN n.webhook_state = 'pending' THEN COALESCE(n.webhook_next_at, now()) END,
           n.webhook_lease_until, n.webhook_delivered_at, n.webhook_error, n.created_at
      FROM notifications n JOIN notification_channels c ON c.type = 'webhook'
     WHERE n.webhook_state <> 'off'
    ON CONFLICT DO NOTHING;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_name = 'notifications' AND column_name = 'telegram_state') THEN
    INSERT INTO notification_deliveries
      (notification_id, channel_id, generation, event, state, attempts, next_at, lease_until, delivered_at, error, created_at)
    SELECT n.id, c.id, 1, 'alert', n.telegram_state, n.telegram_attempts,
           CASE WHEN n.telegram_state = 'pending' THEN COALESCE(n.telegram_next_at, now()) END,
           n.telegram_lease_until, n.telegram_delivered_at, n.telegram_error, n.created_at
      FROM notifications n JOIN notification_channels c ON c.type = 'telegram'
     WHERE n.telegram_state <> 'off'
    ON CONFLICT DO NOTHING;
  END IF;
END
$move$;

DROP INDEX IF EXISTS notifications_webhook_due_idx;
DROP INDEX IF EXISTS notifications_telegram_due_idx;
ALTER TABLE notifications
  DROP COLUMN IF EXISTS webhook_state,
  DROP COLUMN IF EXISTS webhook_attempts,
  DROP COLUMN IF EXISTS webhook_next_at,
  DROP COLUMN IF EXISTS webhook_lease_until,
  DROP COLUMN IF EXISTS webhook_delivered_at,
  DROP COLUMN IF EXISTS webhook_error,
  DROP COLUMN IF EXISTS telegram_state,
  DROP COLUMN IF EXISTS telegram_attempts,
  DROP COLUMN IF EXISTS telegram_next_at,
  DROP COLUMN IF EXISTS telegram_lease_until,
  DROP COLUMN IF EXISTS telegram_delivered_at,
  DROP COLUMN IF EXISTS telegram_error;

-- What Telegram last said about the bot's webhook (getWebhookInfo), checked
-- by the notifications daemon at most every 15 minutes. A verdict only: no
-- URL, no error text.
ALTER TABLE telegram_bot
  ADD COLUMN IF NOT EXISTS hook_state TEXT CHECK (hook_state IS NULL OR hook_state IN ('ok', 'missing', 'elsewhere', 'failing')),
  ADD COLUMN IF NOT EXISTS hook_checked_at TIMESTAMPTZ;
