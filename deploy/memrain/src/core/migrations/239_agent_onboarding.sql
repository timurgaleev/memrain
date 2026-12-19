-- 239_agent_onboarding.sql — the brain owner's answers to job proposals and
-- the first-session suggestion's state.
--
-- One row per key (core/onboard/propose.ts, core/onboard/first-session.ts):
--
--   job:<signal>    the owner's accept or decline of one proposed job, with
--                   the offer id it was given for and who answered
--   first_session   how many sessions the suggestion was delivered to, and
--                   whether the owner turned it off
--
-- State only: no page, fact or loop is copied here. A new table only: no
-- existing table, column, function or trigger changes.

CREATE TABLE IF NOT EXISTS agent_onboarding (
  key         TEXT PRIMARY KEY CHECK (key = 'first_session' OR key ~ '^job:[a-z_]{1,40}$'),
  state       JSONB NOT NULL CHECK (jsonb_typeof(state) = 'object'),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by  TEXT NULL CHECK (updated_by IS NULL OR char_length(updated_by) <= 200)
);
