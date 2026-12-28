-- 263_access_ending.sql: a notice before a connected account loses its access
-- unnoticed.
--
-- Microsoft ends a sign-in that nothing used for 90 days. Every sync renews
-- it, so this happens to an account whose sync is off, and nothing runs that
-- could report it. The `access_ending` notification opens 15 days before, and
-- 14 days before the end date of a pasted key that has one (GitHub).
--
-- Files held because a folder above them could not be read used to stop being
-- tried after ten days, also once the folder answered again. They now use up
-- no tries; the ones that already stopped are due again.
--
-- Changes: one more notification kind; the held files named above are tried
-- on the next sync.

ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN (
      'needs_reconnect', 'deletions_held', 'items_held', 'spend_path_paused', 'daemon_auto_paused',
      'write_gate_hold', 'oauth_client_rejected',
      'webhook_failing', 'connector_stalled', 'telegram_webhook_lost', 'jobs_failing', 'disk_low',
      'source_unread', 'provider_access_open', 'email_bouncing', 'client_secret_ending', 'access_ending'));

UPDATE connector_items SET fail_count = 5, held_until = now()
 WHERE held_reason = 'folder_unread' AND fail_count >= 10;
