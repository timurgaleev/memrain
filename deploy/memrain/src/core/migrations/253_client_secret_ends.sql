-- 253_client_secret_ends.sql — a reminder before an OAuth app's secret ends.
--
-- connector_oauth_clients.secret_ends_on: the day the saved client secret
-- ends at its provider, as the owner read it there (a Microsoft Entra secret
-- lasts 24 months at most). NULL means the owner gave no date, or the secret
-- does not end. A new secret saved without a date clears the old one.
-- From that day on, whatever uses the app stops as soon as it next needs the
-- secret, so the `client_secret_ending` notification opens 30 days before it.
--
-- Changes: one nullable column and one more notification kind. No existing
-- row changes.

ALTER TABLE connector_oauth_clients ADD COLUMN IF NOT EXISTS secret_ends_on DATE;

ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN (
      'needs_reconnect', 'deletions_held', 'items_held', 'spend_path_paused', 'daemon_auto_paused',
      'write_gate_hold', 'oauth_client_rejected',
      'webhook_failing', 'connector_stalled', 'telegram_webhook_lost', 'jobs_failing', 'disk_low',
      'source_unread', 'provider_access_open', 'email_bouncing', 'client_secret_ending'));
