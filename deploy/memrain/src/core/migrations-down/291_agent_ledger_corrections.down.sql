-- 291_agent_ledger_corrections.down.sql: undo migration 291.
-- A release before it counts every action that is done. One that was reversed or corrected becomes `cancelled`, so a refund
-- is not counted as spent again. A refund or a lower amount the owner has not confirmed still uses its budget, which that
-- release cannot tell: it would be free again, so the step back stops and names the actions to decide on.
-- Minutes follow the amounts again there: confirmed minutes without an amount become a confirmed action, as they were
-- before, and the actions whose minutes the owner left open are kept in `config` for a later update.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
-- Before anything is read: a refund saved while this runs is either seen below or waits until it is done.
LOCK TABLE agent_actions IN ACCESS EXCLUSIVE MODE;
DO $down$
DECLARE
  undecided TEXT;
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 291 THEN
    RAISE EXCEPTION '291 down: migration 291 is not the latest applied migration';
  END IF;
  -- The same sum the budgets use (budgetSpentSql in core/actions/ledger.ts), over the longest window there is.
  -- Named is the last correction: confirming it settles all before it.
  SELECT string_agg(DISTINCT COALESCE(later.last, a.action_id), ', ') INTO undecided
    FROM agent_actions a LEFT JOIN LATERAL (
      WITH RECURSIVE c AS (
        SELECT * FROM agent_actions WHERE supersedes = a.action_id
        UNION ALL SELECT n.* FROM agent_actions n JOIN c ON n.supersedes = c.action_id)
      SELECT count(*) AS n, bool_or(c.claim_basis = 'confirmed') AS confirmed, (array_agg(c.action_id ORDER BY c.id DESC))[1] AS last,
             max(c.spent) FILTER (WHERE c.verb = a.verb AND c.currency = a.currency AND lower(btrim(c.counterparty)) IS NOT DISTINCT FROM lower(btrim(a.counterparty))) AS spent
        FROM c) later ON true
   WHERE a.status IN ('done', 'reversed') AND a.spent > COALESCE(later.spent, 0) AND NOT COALESCE(later.confirmed, false)
     AND a.happened_at >= least(date_trunc('month', now() AT TIME ZONE 'UTC'), date_trunc('week', now() AT TIME ZONE 'UTC')) AT TIME ZONE 'UTC'
     AND (later.n > 0 OR (a.status = 'reversed' AND a.claim_basis <> 'confirmed'));
  IF undecided IS NOT NULL THEN
    RAISE EXCEPTION '291 down: these refunds or lower amounts are not confirmed, and the release before would free their budget: %', undecided
      USING HINT = 'Confirm each one with: memrain ledger confirm <action-id>, and --undone for a refund. If one is not true, have the app log the purchase again first.';
  END IF;
END
$down$;

INSERT INTO config (key, value)
SELECT 'agent_ledger.minutes_unconfirmed', string_agg(action_id, ',') FROM agent_actions
 WHERE claim_basis = 'confirmed' AND minutes_saved IS NOT NULL AND NOT minutes_confirmed HAVING count(*) > 0
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
UPDATE agent_actions SET claim_basis = 'confirmed' WHERE minutes_confirmed AND spent IS NULL AND saved IS NULL;

UPDATE agent_actions a SET status = 'cancelled'
 WHERE a.status = 'reversed' OR (a.status = 'done' AND EXISTS (SELECT 1 FROM agent_actions s WHERE s.supersedes = a.action_id AND s.status IN ('done', 'reversed')));
DROP INDEX IF EXISTS agent_actions_supersedes_idx;
ALTER TABLE agent_actions DROP CONSTRAINT IF EXISTS agent_actions_status_check;
ALTER TABLE agent_actions ADD CONSTRAINT agent_actions_status_check CHECK (status IN ('reserved', 'proposed', 'done', 'failed', 'cancelled'));
ALTER TABLE agent_actions DROP COLUMN IF EXISTS supersedes, DROP COLUMN IF EXISTS minutes_confirmed, DROP COLUMN IF EXISTS settle_hash, DROP COLUMN IF EXISTS request_hash;

DELETE FROM migrations WHERE id = 291;
