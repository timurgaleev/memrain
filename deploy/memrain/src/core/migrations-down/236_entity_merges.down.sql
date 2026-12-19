-- 236_entity_merges.down.sql — undo migration 236.
--
--   bun run src/cli.ts apply-migrations --down 236 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 236_entity_merges.down.sql
--
-- Drops the merge records. Merges already made stay as they are, but none of
-- them can be undone with `memrain dedupe undo` any more. It refuses, and
-- changes nothing, unless 236 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 236 THEN
    RAISE EXCEPTION '236 down: migration 236 is not the latest applied migration';
  END IF;
END
$down$;

DROP TABLE IF EXISTS entity_merges;

DELETE FROM migrations WHERE id = 236;
