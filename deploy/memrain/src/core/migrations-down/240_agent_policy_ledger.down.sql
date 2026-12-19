-- 240_agent_policy_ledger.down.sql — undo migration 240.
--
--   bun run src/cli.ts apply-migrations --down 240 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 240_agent_policy_ledger.down.sql
--
-- Drops the owner's agent policy rules and the ledger of outside actions
-- agents recorded. Export them first if they matter:
--   memrain ledger --json > ledger.json
-- Nothing else changes. It refuses, and changes nothing, unless 240 is the
-- latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 240 THEN
    RAISE EXCEPTION '240 down: migration 240 is not the latest applied migration';
  END IF;
END
$down$;

DROP TABLE IF EXISTS agent_actions;
DROP TABLE IF EXISTS agent_policy_rules;

DELETE FROM migrations WHERE id = 240;
