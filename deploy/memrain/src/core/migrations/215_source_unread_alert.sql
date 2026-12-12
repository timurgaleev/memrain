-- 215_source_unread_alert.sql — the source_unread owner notification.
--
-- A source that holds live pages no live credential reads gets one open
-- notification of kind source_unread (core/notifications/health.ts), resolved
-- when a credential is opened to it or the owner marks it private. Only the
-- kind CHECK changes. The private mark is a config row
-- (sources.private_ok.<id>), and the kind's first run is baseline under its
-- own config key (notifications.source_unread_baselined_at), so nothing here
-- writes data.

ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN (
      'needs_reconnect', 'deletions_held', 'items_held', 'spend_path_paused', 'daemon_auto_paused',
      'write_gate_hold', 'oauth_client_rejected',
      'webhook_failing', 'connector_stalled', 'telegram_webhook_lost', 'jobs_failing', 'disk_low',
      'source_unread'));
