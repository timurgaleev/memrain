-- 225_connector_revocations.down.sql — undo migration 225.
--
--   bun run src/cli.ts apply-migrations --down 225 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 225_connector_revocations.down.sql
--
-- Refuses while a revocation is still pending: its sealed token would be
-- lost with the table, never revoked. Otherwise drops the queue (done,
-- failed and manual rows hold no token) and the provider_access_open
-- notifications, and restores the earlier notification kinds. Refuses unless
-- 225 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 225 THEN
    RAISE EXCEPTION '225 down: migration 225 is not the latest applied migration';
  END IF;
  IF to_regclass('connector_revocations') IS NOT NULL
     AND EXISTS (SELECT 1 FROM connector_revocations WHERE state = 'pending') THEN
    RAISE EXCEPTION '225 down: connector revocations are still pending; let them finish (memrain connectors revocations) first';
  END IF;
END
$down$;

DELETE FROM notifications WHERE kind = 'provider_access_open';
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN (
      'needs_reconnect', 'deletions_held', 'items_held', 'spend_path_paused', 'daemon_auto_paused',
      'write_gate_hold', 'oauth_client_rejected',
      'webhook_failing', 'connector_stalled', 'telegram_webhook_lost', 'jobs_failing', 'disk_low',
      'source_unread'));
DROP TABLE IF EXISTS connector_revocations;

DELETE FROM migrations WHERE id = 225;
