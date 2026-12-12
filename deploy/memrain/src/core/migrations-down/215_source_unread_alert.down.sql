-- 215_source_unread_alert.down.sql — undo migration 215.
--
--   bun run src/cli.ts apply-migrations --down 215 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 215_source_unread_alert.down.sql
--
-- Deletes every source_unread notification with its deliveries, the kind's
-- baseline mark and the sources marked private, then narrows the kind CHECK
-- back. Roll the code back first. It refuses unless 215 is the latest
-- migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 215 THEN
    RAISE EXCEPTION '215 down: migration 215 is not the latest applied migration';
  END IF;
END
$down$;

DELETE FROM notifications WHERE kind = 'source_unread';
DELETE FROM config WHERE key = 'notifications.source_unread_baselined_at' OR key LIKE 'sources.private\_ok.%';

ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN (
      'needs_reconnect', 'deletions_held', 'items_held', 'spend_path_paused', 'daemon_auto_paused',
      'write_gate_hold', 'oauth_client_rejected',
      'webhook_failing', 'connector_stalled', 'telegram_webhook_lost', 'jobs_failing', 'disk_low'));

DELETE FROM migrations WHERE id = 215;
