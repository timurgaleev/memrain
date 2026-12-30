-- 272_owner_app_session.sql — the owner signs in to /app with the passkey that opens the admin panel.
--
-- member_web_sessions.via also admits 'admin_passkey': a session opened with
-- a passkey of the admin panel. It belongs to the brain's owner and reads
-- what the admin panel reads; every other kind keeps a member's reach.
--
-- member_web_sessions.wait_until: a passkey made through a recovery code or
-- a setup link waits 24 hours before it may do lasting things, and the
-- session it opens carries the same wait. NULL: no wait.
--
-- Changes: one new nullable column, and the via check widened. No existing row changes.

ALTER TABLE member_web_sessions ADD COLUMN IF NOT EXISTS wait_until TIMESTAMPTZ NULL;

ALTER TABLE member_web_sessions DROP CONSTRAINT IF EXISTS member_web_sessions_via_check;
ALTER TABLE member_web_sessions ADD CONSTRAINT member_web_sessions_via_check CHECK (via IN ('passkey', 'invite', 'oidc', 'admin_passkey'));
