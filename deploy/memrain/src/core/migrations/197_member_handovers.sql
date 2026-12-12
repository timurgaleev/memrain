-- 197_member_handovers.sql — what happened to a former member's personal data.
--
-- `memrain member offboard <id> --personal keep|erase|transfer:<member>`
-- records one row here per applied decision (core/member-handover.ts):
--
--   keep      the data stays where it is, read by no member; the doctor warns
--             after 30 days without a decision.
--   erase     the source was exported and erased (core/member-offboarding.ts).
--   transfer  the whole personal source changed hands: the leaver no longer
--             names it, and the recipient reads it through a group of its own
--             (`group_id`, an ordinary group the transfer creates).
--             `applied_digest` fingerprints the source right after the
--             transfer; an undo refuses once it no longer matches.
--
-- Every decision takes the leaver out of every group; `removed_groups` lists
-- them, so an undo of a transfer puts the leaver back.
--
-- `personal_source_id` and `group_id` have no foreign key on purpose: the
-- record outlives an erased source and an undone group. The source column is
-- not called `source_id`, so the catalog scans that delete a source's rows
-- (offboarding erasure, demo reset) never reach it.
--
-- A new table only: no existing table, column, function or trigger changes.

CREATE TABLE IF NOT EXISTS member_handovers (
  id                  TEXT PRIMARY KEY CHECK (id ~ '^mh_[0-9a-f]{16}$'),
  member_id           TEXT NOT NULL REFERENCES members(id),
  policy              TEXT NOT NULL CHECK (policy IN ('keep', 'erase', 'transfer')),
  recipient_member_id TEXT NULL REFERENCES members(id),
  personal_source_id  TEXT NULL,
  group_id            TEXT NULL,
  removed_groups      TEXT[] NOT NULL DEFAULT '{}',
  plan_hash           TEXT NOT NULL CHECK (plan_hash ~ '^[0-9a-f]{64}$'),
  plan                JSONB NOT NULL DEFAULT '{}'::jsonb,
  applied_digest      TEXT NULL,
  state               TEXT NOT NULL DEFAULT 'applied' CHECK (state IN ('applied', 'undone')),
  actor               TEXT NOT NULL,
  via                 TEXT NOT NULL CHECK (via IN ('cli', 'admin_api')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  undone_at           TIMESTAMPTZ NULL,
  CHECK ((policy = 'transfer') = (recipient_member_id IS NOT NULL)),
  CHECK (policy <> 'transfer' OR (personal_source_id IS NOT NULL AND group_id IS NOT NULL AND applied_digest IS NOT NULL)),
  CHECK ((state = 'undone') = (undone_at IS NOT NULL)),
  CHECK (state = 'applied' OR policy = 'transfer')
);

CREATE INDEX IF NOT EXISTS member_handovers_member_idx ON member_handovers (member_id, created_at DESC);

-- One live transfer per source.
CREATE UNIQUE INDEX IF NOT EXISTS member_handovers_live_source_idx
  ON member_handovers (personal_source_id) WHERE policy = 'transfer' AND state = 'applied';
