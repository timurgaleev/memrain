-- 273_app_session_confirm.sql — a session of the everyday panel remembers when its person last confirmed a passkey.
--
-- member_web_sessions.confirmed_until: until then the session may do what
-- lasts (make a key for an app, add a passkey, open a new place the digest
-- goes to); after it, the person confirms with a passkey again. NULL: never.
-- member_web_sessions.confirm_hash: SHA-256 of the value the browser that
-- confirmed was given; the page sends it with each call, so a copied cookie
-- alone does not share the confirmation.
--
-- Changes: two new nullable columns. No existing row changes.

ALTER TABLE member_web_sessions ADD COLUMN IF NOT EXISTS confirmed_until TIMESTAMPTZ NULL;
ALTER TABLE member_web_sessions ADD COLUMN IF NOT EXISTS confirm_hash TEXT NULL;
