-- 250_open_loops_kept_at.down.sql — undo migration 250.
--
--   bun run src/cli.ts apply-migrations --down 250 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 250_open_loops_kept_at.down.sql
--
-- Drops open_loops.kept_at, and reopens the promises and decisions read out of
-- pages that this release closed as too old (closed_by staleness) or as
-- automated mail (closed_by transactional): the release before cannot list or
-- bring them back. Loops closed any other way keep their state.
-- Refuses unless 250 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 250 THEN
    RAISE EXCEPTION '250 down: migration 250 is not the latest applied migration';
  END IF;
END
$down$;

UPDATE open_loops SET status = 'open', closed_at = NULL, closed_by = NULL, updated_at = NOW()
 WHERE detector = 'llm_extract' AND status <> 'open' AND closed_by IN ('staleness', 'transactional');

ALTER TABLE open_loops DROP COLUMN IF EXISTS kept_at;

DELETE FROM migrations WHERE id = 250;
