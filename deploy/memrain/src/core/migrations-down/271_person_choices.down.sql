-- 271_person_choices.down.sql — undo migration 271.
--
--   bun run src/cli.ts apply-migrations --down 271 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 271_person_choices.down.sql
--
-- Drops who may use each personal feature and what each person lets a model
-- read. The release before it reads every member's own mail and conversations
-- while the brain's switches are on: switch MEMRAIN_LOOPS_EXTRACT and
-- MEMRAIN_LOOPS_REPLY_JUDGE off first where members said no.
-- Refuses unless 271 is the latest migration.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 271 THEN
    RAISE EXCEPTION '271 down: migration 271 is not the latest applied migration';
  END IF;
END
$down$;

DROP TABLE IF EXISTS person_reading;
DROP TABLE IF EXISTS feature_audience_groups;
DROP TABLE IF EXISTS feature_audience;

DELETE FROM migrations WHERE id = 271;
