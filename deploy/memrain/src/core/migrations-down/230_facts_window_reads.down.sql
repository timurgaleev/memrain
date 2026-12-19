-- 230_facts_window_reads.down.sql — undo migration 230.
--
--   bun run src/cli.ts apply-migrations --down 230 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 230_facts_window_reads.down.sql
--
-- Drops the window memo and the cut markers. Nothing is lost but bookkeeping:
-- the next extraction of a page reads every window again, as before 230. It
-- refuses, and changes nothing, unless 230 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 230 THEN
    RAISE EXCEPTION '230 down: migration 230 is not the latest applied migration';
  END IF;
END
$down$;

DROP TABLE IF EXISTS facts_page_cuts;
DROP TABLE IF EXISTS facts_window_reads;

DELETE FROM migrations WHERE id = 230;
