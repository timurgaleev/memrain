-- 241_brain_skills.sql — skills agents write, kept in the brain.
--
-- One row per version of an agent-written skill (core/skills-store/store.ts):
-- the SKILL.md text, its hash, the last check report, and the state:
--
--   draft    written, not checked
--   checked  passed the check (lint, no shadowing, no secret, no steering)
--   failed   the check found errors
--   enabled  served through list_skills and get_skill (one per name)
--   retired  no longer served; kept on file
--
-- member_id is the member whose credential wrote it (NULL: the owner's), and
-- shared serves the enabled version to every member of a team brain. A new
-- table only: no existing table, column, function or trigger changes.

CREATE TABLE IF NOT EXISTS brain_skills (
  id          BIGSERIAL PRIMARY KEY,
  name        TEXT NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  version     INTEGER NOT NULL CHECK (version >= 1),
  body        TEXT NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 32768),
  body_sha    TEXT NOT NULL CHECK (body_sha ~ '^[0-9a-f]{64}$'),
  state       TEXT NOT NULL CHECK (state IN ('draft', 'checked', 'failed', 'enabled', 'retired')),
  report      JSONB NULL CHECK (report IS NULL OR jsonb_typeof(report) = 'object'),
  member_id   TEXT NULL REFERENCES members(id) ON DELETE CASCADE,
  shared      BOOLEAN NOT NULL DEFAULT false,
  author      TEXT NOT NULL CHECK (char_length(author) BETWEEN 1 AND 200),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  enabled_at  TIMESTAMPTZ NULL,
  CONSTRAINT brain_skills_version_uniq UNIQUE (name, version),
  CHECK (NOT shared OR state = 'enabled')
);

CREATE UNIQUE INDEX IF NOT EXISTS brain_skills_one_enabled_idx ON brain_skills (name) WHERE state = 'enabled';
