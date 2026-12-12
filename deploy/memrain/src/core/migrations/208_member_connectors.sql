-- 208_member_connectors.sql — sources a member holds besides its personal one.
--
-- A connector service needs a source of its own kind (mail into a mailbox,
-- calendar into a calendar, files into a drive), so a member that connects
-- its own accounts holds one source per kind: member_sources. Such a source is
-- the member's alone, like its personal source (core/member-isolation.ts).
-- Members are tombstoned, never deleted, so nothing cascades from members.
--
-- connector_accounts.member_id names the member that connected the account;
-- NULL is an account the operator connected, which every existing row is.
--
-- A connect state is bound to the session that started it: an admin session
-- or a member's /app session (the member and the hash of its session id),
-- exactly one of the two.
--
-- A member that holds a connector source makes the brain a team brain, so the
-- source stays closed to the owner and to unbound keys even once only one
-- member is left enabled. memrain_brain_serves_several (migration 181) gains
-- that arm; core/member-isolation.ts readMemberSources reads the same rule.
--
-- connector_audit records the admin's changes to connector settings: an
-- account's daily caps, and whether and with which caps members connect.
-- No foreign keys on purpose: the history outlives the account it describes.

CREATE TABLE IF NOT EXISTS member_sources (
  source_id  TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
  member_id  TEXT NOT NULL REFERENCES members(id),
  kind       TEXT NOT NULL CHECK (kind IN ('mailbox', 'calendar', 'drive')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (member_id, kind)
);

ALTER TABLE connector_accounts ADD COLUMN IF NOT EXISTS member_id TEXT NULL REFERENCES members(id);
CREATE INDEX IF NOT EXISTS idx_connector_accounts_member ON connector_accounts (member_id) WHERE member_id IS NOT NULL;

ALTER TABLE connector_oauth_states ALTER COLUMN admin_session_hash DROP NOT NULL;
ALTER TABLE connector_oauth_states ADD COLUMN IF NOT EXISTS member_id TEXT NULL;
ALTER TABLE connector_oauth_states ADD COLUMN IF NOT EXISTS member_session_hash TEXT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'connector_oauth_states_one_session') THEN
    ALTER TABLE connector_oauth_states ADD CONSTRAINT connector_oauth_states_one_session
      CHECK ((admin_session_hash IS NULL) <> (member_session_hash IS NULL)
         AND ((member_session_hash IS NULL) = (member_id IS NULL)));
  END IF;
END $$;

CREATE OR REPLACE FUNCTION memrain_brain_serves_several() RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT (SELECT count(*) >= 2 FROM members WHERE status = 'enabled')
      OR COALESCE(lower(btrim((SELECT value FROM config WHERE key = 'access.serves'))) = 'several', false)
      OR EXISTS (SELECT 1 FROM member_sources)
$$;

CREATE TABLE IF NOT EXISTS connector_audit (
  id         BIGSERIAL PRIMARY KEY,
  at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor      TEXT NOT NULL,
  account_id UUID NULL,
  action     TEXT NOT NULL,
  detail     JSONB NOT NULL DEFAULT '{}'::jsonb
);
