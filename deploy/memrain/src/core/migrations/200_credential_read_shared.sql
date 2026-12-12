-- 200_credential_read_shared.sql — credentials that read every shared source,
-- now and later.
--
-- A row here switches one credential on: a personal access token by its
-- access_tokens.id, or an OAuth client by its client_id. The token verifier
-- adds the brain's shared sources to such a credential's read set on every
-- request (core/read-shared.ts), so a source federated later is read on the
-- next call with no re-grant. The shared set is `default` plus the federated
-- sources, never an archived or owner-only source, never a call transcript
-- source, never a member's personal source, and never a source shared only
-- with groups the credential's member is not in.
--
-- A side table, so access_tokens and oauth_clients keep their columns. No
-- foreign key: one column names rows of two tables, token ids are never
-- reused, and client ids are random, so a row left behind by a revoked or
-- purged credential switches on nothing. Every change is audited in
-- oauth_grant_audit with the credential's grant revision.
--
-- A source a group was ever given stays restricted once it is taken away
-- again: source_share_restrictions holds it, and the switch reads it only for
-- a member of a group it is shared with now. Without this, unsharing a
-- federated source from its last group would open it to every switched
-- credential. `memrain sources unrestrict <src> --yes` lifts it;
-- source_share_restriction_audit records both directions. Sources groups
-- already share are recorded here at once.
--
-- New tables only: no existing table, column, function or trigger changes.
CREATE TABLE IF NOT EXISTS credential_read_shared (
  credential_kind TEXT NOT NULL CHECK (credential_kind IN ('token', 'client')),
  credential_id   TEXT NOT NULL CHECK (length(credential_id) BETWEEN 1 AND 200),
  actor           TEXT NOT NULL,
  via             TEXT NOT NULL CHECK (via IN ('cli', 'admin_api')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (credential_kind, credential_id)
);

CREATE TABLE IF NOT EXISTS source_share_restrictions (
  source_id   TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
  actor       TEXT NOT NULL,
  via         TEXT NOT NULL CHECK (via IN ('cli', 'admin_api', 'app', 'migration')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- No foreign key: the history outlives a deleted source.
CREATE TABLE IF NOT EXISTS source_share_restriction_audit (
  id          BIGSERIAL PRIMARY KEY,
  source_id   TEXT NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('restrict', 'unrestrict')),
  actor       TEXT NOT NULL,
  via         TEXT NOT NULL CHECK (via IN ('cli', 'admin_api', 'app', 'migration')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

WITH added AS (
  INSERT INTO source_share_restrictions (source_id, actor, via)
  SELECT DISTINCT source_id, 'migration-200', 'migration' FROM group_sources
  ON CONFLICT (source_id) DO NOTHING
  RETURNING source_id
)
INSERT INTO source_share_restriction_audit (source_id, action, actor, via)
SELECT source_id, 'restrict', 'migration-200', 'migration' FROM added;
