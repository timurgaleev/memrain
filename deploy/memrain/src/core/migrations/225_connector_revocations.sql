-- 225_connector_revocations.sql — ending a leaver's connector access at the
-- provider (core/connectors/revocations.ts).
--
-- Offboarding (keep, transfer, erase) disconnects every account of the
-- leaver inside its own transaction and calls no provider. Each account that
-- held a credential gets one row here, written in that same transaction while
-- every account row still exists:
--
--   decision 'revoke'  the provider can end the token (Google, Slack) and no
--                      live account outside the leaver's shares its grant:
--                      the sealed credential is MOVED here (the account's own
--                      row is deleted), state 'pending', and a job revokes it
--                      after the commit, retrying for 24 hours.
--   decision 'manual'  the provider has no way for Memrain to end it
--                      (Microsoft, GitHub, Fireflies), another live account
--                      holds the same grant, or the operator, not the leaver,
--                      connected the account: no token is kept, state
--                      'manual', and the owner gets a to-do.
--
-- The provider user id and the OAuth app that issued the token (the
-- account's pin, null before it) are snapshotted, so the job never re-reads
-- account rows an erase deleted; there is no foreign key to
-- connector_accounts for the same reason. One user's tokens under one app are
-- one grant, revoked once; under two apps they are two. A sealed copy exists only while the row is pending: once
-- revoked, failed or found already dead it is deleted. `last_error` is a code,
-- never a provider body. `cleared_at` is the owner marking a to-do or a
-- failure done, which closes its notification.
--
-- A reconnect that moves an account to another OAuth app (reason
-- 'app_switched') queues the token the old app issued the same way, in the
-- reconnect's transaction, and so does a renewal by the old app that finishes
-- after it: the old app's grant is ended at the provider unless another live
-- account still uses it.
--
-- The notification kind `provider_access_open` points at open rows (failed
-- or manual, not cleared), one per former member and provider.

CREATE TABLE IF NOT EXISTS connector_revocations (
  id               BIGSERIAL PRIMARY KEY,
  account_id       UUID NOT NULL,
  provider         TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{0,63}$'),
  member_id        TEXT,
  provider_user_id TEXT CHECK (provider_user_id IS NULL OR length(provider_user_id) <= 200),
  oauth_client_id  TEXT CHECK (oauth_client_id IS NULL OR length(oauth_client_id) <= 512),
  decision         TEXT NOT NULL CHECK (decision IN ('revoke', 'manual')),
  manual_reason    TEXT CHECK (manual_reason IS NULL OR manual_reason IN ('no_revoke_api', 'shared_grant', 'unknown_identity', 'operator_connected')),
  reason           TEXT NOT NULL CHECK (reason IN ('member_offboarded', 'app_switched')),
  state            TEXT NOT NULL CHECK (state IN ('pending', 'done', 'failed', 'manual')),
  kek_id           TEXT,
  nonce            TEXT,
  ciphertext       TEXT,
  attempts         INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error       TEXT CHECK (last_error IS NULL OR last_error ~ '^[a-z_]{1,64}$'),
  cleared_at       TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((state = 'pending') = (ciphertext IS NOT NULL)),
  CHECK ((ciphertext IS NULL) = (kek_id IS NULL) AND (ciphertext IS NULL) = (nonce IS NULL)),
  CHECK ((decision = 'manual') = (manual_reason IS NOT NULL)),
  CHECK (decision = 'revoke' OR state = 'manual')
);

CREATE INDEX IF NOT EXISTS connector_revocations_due_idx ON connector_revocations (next_at) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS connector_revocations_account_idx ON connector_revocations (account_id);
CREATE INDEX IF NOT EXISTS connector_revocations_open_idx ON connector_revocations (member_id, provider)
  WHERE state IN ('failed', 'manual') AND cleared_at IS NULL;

ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN (
      'needs_reconnect', 'deletions_held', 'items_held', 'spend_path_paused', 'daemon_auto_paused',
      'write_gate_hold', 'oauth_client_rejected',
      'webhook_failing', 'connector_stalled', 'telegram_webhook_lost', 'jobs_failing', 'disk_low',
      'source_unread', 'provider_access_open'));
