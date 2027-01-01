-- 290_agent_policy_approval.down.sql: undo migration 290.
-- A release before it lets an agent act on every allow. A rule that allowed a money or account action but asked each time
-- becomes `ask`, so nothing starts to happen without a question. An allow for `any` action becomes `ask` for all of them.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 290 THEN
    RAISE EXCEPTION '290 down: migration 290 is not the latest applied migration';
  END IF;
END
$down$;

UPDATE agent_policy_rules SET decision = 'ask'
 WHERE decision = 'allow' AND approval = 'default' AND retired_at IS NULL AND verb IN ('any', 'spend', 'cancel', 'sign_up', 'dispute');
ALTER TABLE agent_policy_rules DROP COLUMN IF EXISTS approval;

DELETE FROM migrations WHERE id = 290;
