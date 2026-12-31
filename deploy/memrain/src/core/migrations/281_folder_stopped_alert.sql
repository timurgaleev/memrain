-- 281_folder_stopped_alert.sql: a notice when a folder on the server stops being read.
--
-- A drive or share that is not connected leaves its folder source offline, and
-- a scan that finds many files gone at once keeps their pages and waits. Both
-- were visible only to `memrain folder status`. The `folder_stopped`
-- notification opens for either.
--
-- Changes: one more notification kind. No row changes.

ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN (
      'needs_reconnect', 'deletions_held', 'items_held', 'spend_path_paused', 'daemon_auto_paused',
      'write_gate_hold', 'oauth_client_rejected',
      'webhook_failing', 'connector_stalled', 'telegram_webhook_lost', 'jobs_failing', 'disk_low',
      'source_unread', 'provider_access_open', 'email_bouncing', 'client_secret_ending', 'access_ending',
      'folder_stopped'));
