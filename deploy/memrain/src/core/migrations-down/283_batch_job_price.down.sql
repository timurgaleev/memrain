-- 283_batch_job_price.down.sql: undo migration 283. Drops the price kept with
-- each batch job and the maximum kept with each request; a job still out is
-- charged at the price in force when it is collected. Calls the provider turned
-- away become 'refused', the older outcome that also says nothing was charged.
-- A booked batch no longer says that part of its cost is unknown.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 283 THEN
    RAISE EXCEPTION '283 down: migration 283 is not the latest applied migration';
  END IF;
END
$down$;

ALTER TABLE mcp_spend_log DROP CONSTRAINT IF EXISTS mcp_spend_log_outcome_check;
UPDATE mcp_spend_log SET outcome = 'refused' WHERE outcome = 'rejected';
ALTER TABLE mcp_spend_log ADD CONSTRAINT mcp_spend_log_outcome_check
  CHECK (outcome IS NULL OR outcome IN ('ok', 'error', 'halted', 'refused'));
ALTER TABLE mcp_spend_log DROP COLUMN IF EXISTS cost_incomplete;
DROP INDEX IF EXISTS idx_mcp_spend_reservations_job;
ALTER TABLE mcp_spend_reservations DROP COLUMN IF EXISTS job_id;
ALTER TABLE llm_batch_items DROP COLUMN IF EXISTS max_usd;
ALTER TABLE llm_batch_jobs DROP COLUMN IF EXISTS price;

DELETE FROM migrations WHERE id = 283;
