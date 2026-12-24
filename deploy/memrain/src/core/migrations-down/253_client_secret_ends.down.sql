-- 253_client_secret_ends.down.sql — undo migration 253.
--
--   bun run src/cli.ts apply-migrations --down 253 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 253_client_secret_ends.down.sql
--
-- Drops the end dates the owner entered (they must be entered again after an
-- up) and the client_secret_ending notifications, and restores the earlier
-- notification kinds. The saved apps and their secrets stay. Refuses unless
-- 253 is the latest migration.
--
-- A release that records no private origins may run next, so the marker that
-- says every page has its own goes too: the next start of a newer release marks
-- what was built in between. Marking a page twice changes nothing.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 253 THEN
    RAISE EXCEPTION '253 down: migration 253 is not the latest applied migration';
  END IF;
END
$down$;

DELETE FROM notifications WHERE kind = 'client_secret_ending';
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN (
      'needs_reconnect', 'deletions_held', 'items_held', 'spend_path_paused', 'daemon_auto_paused',
      'write_gate_hold', 'oauth_client_rejected',
      'webhook_failing', 'connector_stalled', 'telegram_webhook_lost', 'jobs_failing', 'disk_low',
      'source_unread', 'provider_access_open', 'email_bouncing'));
ALTER TABLE connector_oauth_clients DROP COLUMN IF EXISTS secret_ends_on;

DELETE FROM config WHERE key IN ('access.private_origins_at', 'access.private_origins_followed_at');

DELETE FROM migrations WHERE id = 253;
