-- 243_job_admission.down.sql — undo migration 243.
--
--   bun run src/cli.ts apply-migrations --down 243 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 243_job_admission.down.sql
--
-- Drops the waiting-jobs index; admission keeps working, only slower. It
-- refuses, and changes nothing, unless 243 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 243 THEN
    RAISE EXCEPTION '243 down: migration 243 is not the latest applied migration';
  END IF;
END
$down$;

DROP INDEX IF EXISTS jobs_pending_kind_idx;

DELETE FROM migrations WHERE id = 243;
