-- 252_email_transport.sql — sending the morning digest by email (SMTP).
--
-- email_transport: one row (id = 1). The SMTP password, sealed by the
-- connector vault under the KEK with AAD naming the server and user it was
-- given for (password_host, password_user), so a password saved for one
-- server is never sent to another: changing the host or user in the settings
-- leaves it unopened until it is entered again. The unsubscribe signing key,
-- 32 random bytes sealed the same way: List-Unsubscribe links are HMACs under
-- it, and a key rotation reseals it, so links in mail already sent keep
-- working. Nothing here is stored in the clear.
--
-- email_bounces: consecutive permanent refusals per email destination (the
-- receiving server refused the recipient or the message). A delivery that is
-- accepted clears the row; the third refusal in a row pauses the destination
-- (paused_at) and opens an `email_bouncing` notification, which resolves when
-- the row is cleared (the destination is switched on again, gets another
-- address or is removed). destination_id is the digest destination
-- (digest_destinations, migration 251); removing it removes its count.
--
-- Changes: two new tables and one more notification kind. No existing row changes.

CREATE TABLE IF NOT EXISTS email_transport (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  password_host TEXT,
  password_user TEXT,
  password_kek_id TEXT,
  password_nonce TEXT,
  password_ciphertext TEXT,
  password_updated_at TIMESTAMPTZ,
  unsubscribe_kek_id TEXT,
  unsubscribe_nonce TEXT,
  unsubscribe_ciphertext TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((password_ciphertext IS NULL) = (password_kek_id IS NULL)
     AND (password_ciphertext IS NULL) = (password_nonce IS NULL)
     AND (password_ciphertext IS NULL) = (password_host IS NULL)),
  CHECK ((unsubscribe_ciphertext IS NULL) = (unsubscribe_kek_id IS NULL)
     AND (unsubscribe_ciphertext IS NULL) = (unsubscribe_nonce IS NULL))
);

CREATE TABLE IF NOT EXISTS email_bounces (
  destination_id BIGINT PRIMARY KEY CHECK (destination_id > 0) REFERENCES digest_destinations(id) ON DELETE CASCADE,
  consecutive INTEGER NOT NULL DEFAULT 0 CHECK (consecutive >= 0),
  last_code TEXT CHECK (last_code IS NULL OR last_code ~ '^[a-z0-9_]{1,40}$'),
  last_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  paused_at TIMESTAMPTZ
);

ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN (
      'needs_reconnect', 'deletions_held', 'items_held', 'spend_path_paused', 'daemon_auto_paused',
      'write_gate_hold', 'oauth_client_rejected',
      'webhook_failing', 'connector_stalled', 'telegram_webhook_lost', 'jobs_failing', 'disk_low',
      'source_unread', 'provider_access_open', 'email_bouncing'));
