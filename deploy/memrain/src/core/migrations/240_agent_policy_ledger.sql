-- 240_agent_policy_ledger.sql — the owner's agent action policy and the
-- ledger of outside actions agents took.
--
-- agent_policy_rules: what an agent may do outside the brain for the owner
-- (send, spend, publish, ...): allow, ask or deny, optionally capped per
-- action (max_amount) and per day, week or month (budget_amount), for every
-- credential or for one member's (member_id). Written by the owner from the
-- brain host CLI only; agents read them (policy_check).
--
-- agent_actions: one row per outside action an agent recorded (log_action)
-- or a spend it held first (policy_reserve). A hold counts against budgets
-- until it is settled or its hold_expires_at passes. Amounts are numbers the
-- agent reported, each marked evidenced (a page slug backs it), estimated or
-- confirmed by the owner; nothing here is computed by a model.
--
-- New tables only: no existing table, column, function or trigger changes.

CREATE TABLE IF NOT EXISTS agent_policy_rules (
  id             BIGSERIAL PRIMARY KEY,
  verb           TEXT NOT NULL CHECK (verb ~ '^[a-z_]{1,20}$'),
  decision       TEXT NOT NULL CHECK (decision IN ('allow', 'ask', 'deny')),
  merchant       TEXT NULL CHECK (merchant IS NULL OR char_length(merchant) BETWEEN 1 AND 200),
  recipient      TEXT NULL CHECK (recipient IS NULL OR recipient IN ('self', 'household', 'known', 'new')),
  currency       TEXT NULL CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  max_amount     NUMERIC(14, 2) NULL CHECK (max_amount IS NULL OR max_amount >= 0),
  budget_window  TEXT NULL CHECK (budget_window IS NULL OR budget_window IN ('day', 'week', 'month')),
  budget_amount  NUMERIC(14, 2) NULL CHECK (budget_amount IS NULL OR budget_amount >= 0),
  enforce        BOOLEAN NOT NULL DEFAULT false,
  member_id      TEXT NULL REFERENCES members(id) ON DELETE CASCADE,
  note           TEXT NULL CHECK (note IS NULL OR char_length(note) <= 300),
  created_by     TEXT NOT NULL CHECK (char_length(created_by) BETWEEN 1 AND 200),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  retired_at     TIMESTAMPTZ NULL,
  CHECK ((max_amount IS NULL AND budget_amount IS NULL) OR currency IS NOT NULL),
  CHECK ((budget_window IS NULL) = (budget_amount IS NULL))
);

CREATE INDEX IF NOT EXISTS agent_policy_rules_live_idx ON agent_policy_rules (verb) WHERE retired_at IS NULL;

CREATE TABLE IF NOT EXISTS agent_actions (
  id               BIGSERIAL PRIMARY KEY,
  action_id        TEXT NOT NULL UNIQUE CHECK (action_id ~ '^act_[0-9a-f]{24}$'),
  request_id       TEXT NULL CHECK (request_id IS NULL OR char_length(request_id) BETWEEN 8 AND 100),
  principal        TEXT NOT NULL CHECK (char_length(principal) BETWEEN 1 AND 200),
  member_id        TEXT NULL REFERENCES members(id) ON DELETE SET NULL,
  source_id        TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  verb             TEXT NOT NULL CHECK (verb ~ '^[a-z_]{1,20}$'),
  status           TEXT NOT NULL CHECK (status IN ('reserved', 'proposed', 'done', 'failed', 'cancelled')),
  summary          TEXT NOT NULL CHECK (char_length(summary) BETWEEN 1 AND 200),
  counterparty     TEXT NULL CHECK (counterparty IS NULL OR char_length(counterparty) <= 200),
  harness          TEXT NULL CHECK (harness IS NULL OR char_length(harness) <= 100),
  currency         TEXT NULL CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  spent            NUMERIC(14, 2) NULL CHECK (spent IS NULL OR spent >= 0),
  saved            NUMERIC(14, 2) NULL CHECK (saved IS NULL OR saved >= 0),
  saved_period     TEXT NULL CHECK (saved_period IS NULL OR saved_period IN ('once', 'monthly', 'yearly')),
  claim_basis      TEXT NOT NULL DEFAULT 'none' CHECK (claim_basis IN ('none', 'estimated', 'evidenced', 'confirmed')),
  minutes_saved    INTEGER NULL CHECK (minutes_saved IS NULL OR minutes_saved BETWEEN 0 AND 100000),
  evidence         JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(evidence) = 'array'),
  approval_by      TEXT NOT NULL DEFAULT 'none' CHECK (approval_by IN ('owner', 'policy', 'none')),
  rule_id          BIGINT NULL REFERENCES agent_policy_rules(id) ON DELETE SET NULL,
  hold_amount      NUMERIC(14, 2) NULL CHECK (hold_amount IS NULL OR hold_amount >= 0),
  hold_expires_at  TIMESTAMPTZ NULL,
  happened_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((spent IS NULL AND saved IS NULL AND hold_amount IS NULL) OR currency IS NOT NULL),
  CHECK ((saved IS NULL) = (saved_period IS NULL)),
  CHECK ((status = 'reserved') = (hold_amount IS NOT NULL AND hold_expires_at IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS agent_actions_request_idx ON agent_actions (principal, request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS agent_actions_happened_idx ON agent_actions (happened_at DESC);
