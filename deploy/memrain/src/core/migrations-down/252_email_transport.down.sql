-- 252_email_transport.down.sql — undo migration 252.
--
--   bun run src/cli.ts apply-migrations --down 252 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 252_email_transport.down.sql
--
-- Drops the sealed SMTP password and unsubscribe key (the password must be
-- entered again after an up; unsubscribe links in mail already sent stop
-- working), the bounce counters and the email_bouncing notifications, and
-- restores the earlier notification kinds. Refuses unless 252 is the latest
-- migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 252 THEN
    RAISE EXCEPTION '252 down: migration 252 is not the latest applied migration';
  END IF;
END
$down$;

DELETE FROM notifications WHERE kind = 'email_bouncing';
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN (
      'needs_reconnect', 'deletions_held', 'items_held', 'spend_path_paused', 'daemon_auto_paused',
      'write_gate_hold', 'oauth_client_rejected',
      'webhook_failing', 'connector_stalled', 'telegram_webhook_lost', 'jobs_failing', 'disk_low',
      'source_unread', 'provider_access_open'));
DROP TABLE IF EXISTS email_bounces;
DROP TABLE IF EXISTS email_transport;

DELETE FROM migrations WHERE id = 252;
