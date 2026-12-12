-- 206_health_alert_indexes.down.sql — undo migration 206.
--
--   bun run src/cli.ts apply-migrations --down 206 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 206_health_alert_indexes.down.sql
--
-- Drops the two job indexes the health checks read through; the checks still
-- work, scanning more of the job history. It refuses unless 206 is the latest
-- migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 206 THEN
    RAISE EXCEPTION '206 down: migration 206 is not the latest applied migration';
  END IF;
END
$down$;

DROP INDEX IF EXISTS jobs_failed_finished_idx;
DROP INDEX IF EXISTS jobs_voicenotes_finished_idx;
DELETE FROM migrations WHERE id = 206;
