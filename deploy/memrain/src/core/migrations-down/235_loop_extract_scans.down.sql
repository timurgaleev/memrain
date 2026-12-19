-- 235_loop_extract_scans.down.sql — undo migration 235.
--
--   bun run src/cli.ts apply-migrations --down 235 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 235_loop_extract_scans.down.sql
--
-- Drops the loops extractor's record of which page revisions it read. Loops
-- it opened stay; after a re-apply every thread page in its window is read
-- (and paid for) once more. It refuses, and changes nothing, unless 235 is
-- the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 235 THEN
    RAISE EXCEPTION '235 down: migration 235 is not the latest applied migration';
  END IF;
END
$down$;

DROP TABLE IF EXISTS loop_extract_scans;

DELETE FROM migrations WHERE id = 235;
