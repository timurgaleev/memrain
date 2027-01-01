-- 290_agent_policy_approval.sql: whether an allowed action still asks the user each time.
--
-- approval   read on an allow rule only, for the actions that touch money or an account (spend, cancel, sign up, dispute):
--              default   the agent asks the user each time, although the rule allows it
--              none      the agent may act without asking
--
-- Every rule there is keeps the answer it gives today: none. The same holds for a rule that a release before this one adds.
-- A new rule says it by itself (core/actions/policy.ts).

ALTER TABLE agent_policy_rules ADD COLUMN IF NOT EXISTS approval TEXT NOT NULL DEFAULT 'none' CHECK (approval IN ('default', 'none'));
