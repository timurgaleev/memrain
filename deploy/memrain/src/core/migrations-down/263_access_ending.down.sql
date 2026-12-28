-- 263_access_ending.down.sql: undo migration 263. Deletes the access_ending
-- notifications and restores the earlier notification kinds.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 263 THEN
    RAISE EXCEPTION '263 down: migration 263 is not the latest applied migration';
  END IF;
END
$down$;

DELETE FROM notifications WHERE kind = 'access_ending';
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN (
      'needs_reconnect', 'deletions_held', 'items_held', 'spend_path_paused', 'daemon_auto_paused',
      'write_gate_hold', 'oauth_client_rejected',
      'webhook_failing', 'connector_stalled', 'telegram_webhook_lost', 'jobs_failing', 'disk_low',
      'source_unread', 'provider_access_open', 'email_bouncing', 'client_secret_ending'));

DELETE FROM migrations WHERE id = 263;
