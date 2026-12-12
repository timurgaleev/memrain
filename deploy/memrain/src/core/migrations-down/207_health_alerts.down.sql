-- 207_health_alerts.down.sql — undo migration 207.
--
--   bun run src/cli.ts apply-migrations --down 207 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 207_health_alerts.down.sql
--
-- Puts the webhook and Telegram delivery state back on notifications, taken
-- from each notification's current incident, and drops the channel and
-- delivery tables. Slack and Teams channels, their sealed URLs and their
-- deliveries are deleted, and so are notifications of the five health kinds.
-- Roll the code back first. It refuses unless 207 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 207 THEN
    RAISE EXCEPTION '207 down: migration 207 is not the latest applied migration';
  END IF;
END
$down$;

DELETE FROM config WHERE key = 'notifications.health_baselined_at';

ALTER TABLE telegram_bot
  DROP COLUMN IF EXISTS hook_state,
  DROP COLUMN IF EXISTS hook_checked_at;

DELETE FROM notifications WHERE kind IN ('webhook_failing', 'connector_stalled', 'telegram_webhook_lost', 'jobs_failing', 'disk_low');

ALTER TABLE notifications
  ADD COLUMN IF NOT EXISTS webhook_state TEXT NOT NULL DEFAULT 'off'
    CHECK (webhook_state IN ('off', 'pending', 'delivered', 'failed', 'cancelled')),
  ADD COLUMN IF NOT EXISTS webhook_attempts INTEGER NOT NULL DEFAULT 0 CHECK (webhook_attempts >= 0),
  ADD COLUMN IF NOT EXISTS webhook_next_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS webhook_lease_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS webhook_delivered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS webhook_error TEXT CHECK (webhook_error IS NULL OR webhook_error ~ '^[a-z0-9_]{1,40}$'),
  ADD COLUMN IF NOT EXISTS telegram_state TEXT NOT NULL DEFAULT 'off'
    CHECK (telegram_state IN ('off', 'pending', 'delivered', 'failed', 'cancelled')),
  ADD COLUMN IF NOT EXISTS telegram_attempts INTEGER NOT NULL DEFAULT 0 CHECK (telegram_attempts >= 0),
  ADD COLUMN IF NOT EXISTS telegram_next_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS telegram_lease_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS telegram_delivered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS telegram_error TEXT CHECK (telegram_error IS NULL OR telegram_error ~ '^[a-z0-9_]{1,40}$');

UPDATE notifications n
   SET webhook_state = d.state, webhook_attempts = d.attempts, webhook_next_at = d.next_at,
       webhook_lease_until = d.lease_until, webhook_delivered_at = d.delivered_at, webhook_error = d.error
  FROM notification_deliveries d JOIN notification_channels c ON c.id = d.channel_id AND c.type = 'webhook'
 WHERE d.notification_id = n.id AND d.generation = n.generation AND d.event = 'alert';
UPDATE notifications n
   SET telegram_state = d.state, telegram_attempts = d.attempts, telegram_next_at = d.next_at,
       telegram_lease_until = d.lease_until, telegram_delivered_at = d.delivered_at, telegram_error = d.error
  FROM notification_deliveries d JOIN notification_channels c ON c.id = d.channel_id AND c.type = 'telegram'
 WHERE d.notification_id = n.id AND d.generation = n.generation AND d.event = 'alert';

CREATE INDEX IF NOT EXISTS notifications_webhook_due_idx ON notifications (webhook_next_at)
  WHERE webhook_state = 'pending';
CREATE INDEX IF NOT EXISTS notifications_telegram_due_idx ON notifications (telegram_next_at)
  WHERE telegram_state = 'pending';

DROP TABLE IF EXISTS notification_deliveries;
DROP TABLE IF EXISTS notification_channels;

ALTER TABLE notifications DROP COLUMN IF EXISTS generation;
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN (
      'needs_reconnect', 'deletions_held', 'items_held', 'spend_path_paused', 'daemon_auto_paused',
      'write_gate_hold', 'oauth_client_rejected'));

DELETE FROM migrations WHERE id = 207;
