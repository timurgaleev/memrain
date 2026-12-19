-- 232_standing_rules.sql — standing rules saved by the `correct` tool.
--
-- One row per rule the user told an agent to keep following ("Alice is VP
-- Engineering; never call her the CTO"), saved together with the fact it
-- corrects (core/rules/standing-rules.ts). Its id is rules/<scope>/<name>.
--
--   status       proposed -> active -> retired, or proposed -> rejected; never
--                back. A rule saved by someone other than the brain owner stays
--                proposed, with its fact unchanged, until the owner approves.
--   fact_action  what the correction does to the wrong fact: replace it with
--                corrected_fact, withdraw it, or nothing.
--   fact_state   none (no fact step), waiting (owner approval pending),
--                running (one call is fixing the fact, since fact_started_at),
--                done (new_fact_id set for a replace), failed (fact_error says
--                why; calling correct again with the same rule retries it).
--   author       the writer principal; by_owner marks the owner's own rules.
--
-- A new table only: no existing table, column, function or trigger changes.

CREATE TABLE IF NOT EXISTS standing_rules (
  id             BIGSERIAL PRIMARY KEY,
  source_id      TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  scope          TEXT NOT NULL CHECK (scope IN ('me', 'team')),
  name           TEXT NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9-]{0,79}$'),
  rule           TEXT NOT NULL CHECK (char_length(rule) BETWEEN 1 AND 300),
  status         TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'active', 'retired', 'rejected')),
  entity_slug    TEXT NULL,
  fact_action    TEXT NOT NULL DEFAULT 'none' CHECK (fact_action IN ('none', 'replace', 'withdraw')),
  fact_id        BIGINT NULL,
  corrected_fact TEXT NULL CHECK (corrected_fact IS NULL OR char_length(corrected_fact) BETWEEN 1 AND 2000),
  fact_state     TEXT NOT NULL DEFAULT 'none' CHECK (fact_state IN ('none', 'waiting', 'running', 'done', 'failed')),
  fact_started_at TIMESTAMPTZ NULL,
  new_fact_id    BIGINT NULL,
  fact_error     TEXT NULL,
  author         TEXT NOT NULL,
  author_member  TEXT NULL,
  by_owner       BOOLEAN NOT NULL DEFAULT false,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at     TIMESTAMPTZ NULL,
  decided_by     TEXT NULL,
  CHECK ((fact_action = 'none') = (fact_id IS NULL)),
  CHECK ((fact_action = 'replace') = (corrected_fact IS NOT NULL)),
  CHECK ((fact_action = 'none') = (fact_state = 'none'))
);

-- One open rule per wording and scope in a source; a retired or rejected rule
-- frees its name for a new one.
CREATE UNIQUE INDEX IF NOT EXISTS standing_rules_open_name_uniq
  ON standing_rules (source_id, scope, name) WHERE status IN ('proposed', 'active');
CREATE INDEX IF NOT EXISTS standing_rules_status_idx ON standing_rules (status, scope, created_at);
