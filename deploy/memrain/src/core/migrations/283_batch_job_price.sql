-- 283_batch_job_price.sql: what a sent call may cost is kept with it.
--
-- A batch is set aside at one price and collected hours later. A price changed
-- in between was used to charge it, so the charge could rise above the amount
-- that was checked against the day's limit. The job row had no place for the
-- price it was checked at, and a missing answer kept the whole batch's amount
-- set aside, since nothing said what that one request could cost.
--
-- A queued job that was cut off after a paid call and picked up again did not
-- know about that call, so it could spend its own limit twice.
--
-- Calls the provider turned away were counted as paid calls of unknown cost.
--
-- A batch whose answers came back without their token counts was booked at the
-- known part of its cost and looked complete.
--
-- Changes:
--   llm_batch_jobs.price            the model's prices per 1,000,000 tokens at the time of the hold
--   llm_batch_items.max_usd         the most that request can cost in its batch
--   mcp_spend_reservations.job_id   the queued job the call is made for
--   mcp_spend_log.outcome           also takes 'rejected': turned away, nothing charged
--   mcp_spend_log.cost_incomplete   spend_cents is only the known part of the cost
-- Rows written before stay empty: such a batch is charged at the price in force
-- when it is collected and keeps its whole amount for a missing answer, as before.

ALTER TABLE llm_batch_jobs ADD COLUMN IF NOT EXISTS price JSONB NULL;
ALTER TABLE llm_batch_items ADD COLUMN IF NOT EXISTS max_usd NUMERIC(12, 6) NULL CHECK (max_usd >= 0);
ALTER TABLE mcp_spend_reservations ADD COLUMN IF NOT EXISTS job_id TEXT NULL;
CREATE INDEX IF NOT EXISTS idx_mcp_spend_reservations_job
  ON mcp_spend_reservations (job_id) WHERE job_id IS NOT NULL;

ALTER TABLE mcp_spend_log DROP CONSTRAINT IF EXISTS mcp_spend_log_outcome_check;
ALTER TABLE mcp_spend_log ADD CONSTRAINT mcp_spend_log_outcome_check
  CHECK (outcome IS NULL OR outcome IN ('ok', 'error', 'halted', 'refused', 'rejected'));
ALTER TABLE mcp_spend_log ADD COLUMN IF NOT EXISTS cost_incomplete BOOLEAN NOT NULL DEFAULT FALSE;
