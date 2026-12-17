-- 224_connector_identity_notice.sql — the `identity_changed` connector notice.
--
-- An account connected before connectors recorded the provider's user id
-- (Google's `sub`) learns it at its next token renewal (core/connectors/
-- runtime.ts learnUserId), but only while the address the provider names is
-- still the account's label. When it is not (the address was renamed, or
-- another user stands behind the grant), nothing is stored and this notice
-- opens for the owner, who disconnects the account and connects it again.

ALTER TABLE connector_notices DROP CONSTRAINT IF EXISTS connector_notices_kind_check;
ALTER TABLE connector_notices ADD CONSTRAINT connector_notices_kind_check
  CHECK (kind IN ('needs_reconnect', 'mass_delete_held', 'items_held', 'identity_changed'));
