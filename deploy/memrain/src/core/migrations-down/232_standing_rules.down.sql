-- 232_standing_rules.down.sql — undo migration 232.
--
--   bun run src/cli.ts apply-migrations --down 232 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 232_standing_rules.down.sql
--
-- Drops the standing rules. It refuses while a rule is proposed or active:
-- the user's saved rules would be lost. Retire or reject them first
-- (correct {rule_id, decision}). Facts the corrections changed stay changed.
-- It also refuses, and changes nothing, unless 232 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 232 THEN
    RAISE EXCEPTION '232 down: migration 232 is not the latest applied migration';
  END IF;
  IF to_regclass('standing_rules') IS NOT NULL
     AND EXISTS (SELECT 1 FROM standing_rules WHERE status IN ('proposed', 'active')) THEN
    RAISE EXCEPTION '232 down: a standing rule is proposed or active and would be lost; retire or reject it first';
  END IF;
END
$down$;

DROP TABLE IF EXISTS standing_rules;

DELETE FROM migrations WHERE id = 232;
