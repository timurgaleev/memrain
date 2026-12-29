-- 267_open_loops_later.down.sql — undo migration 267.
--
--   bun run src/cli.ts apply-migrations --down 267 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 267_open_loops_later.down.sql
--
-- Drops the three columns. A postponed loop is open, so the release before
-- lists it at once; nothing is closed or lost but the dates.
-- Refuses unless 267 is the latest migration.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 267 THEN
    RAISE EXCEPTION '267 down: migration 267 is not the latest applied migration';
  END IF;
END
$down$;

ALTER TABLE open_loops DROP COLUMN IF EXISTS snoozed_until;
ALTER TABLE open_loops DROP COLUMN IF EXISTS asked_at;
ALTER TABLE loop_extract_scans DROP COLUMN IF EXISTS attempts;

DELETE FROM migrations WHERE id = 267;
