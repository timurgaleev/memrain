-- 277_pages_live_deleted_indexes.down.sql: undo migration 277.
--
--   bun run src/cli.ts apply-migrations --down 277 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 277_pages_live_deleted_indexes.down.sql
--
-- The counts are slower again; nothing else changes. Refuses unless 277 is the
-- latest migration.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 277 THEN
    RAISE EXCEPTION '277 down: migration 277 is not the latest applied migration';
  END IF;
END
$down$;

DROP INDEX IF EXISTS pages_live_slug_idx;
DROP INDEX IF EXISTS pages_deleted_slug_idx;

DELETE FROM migrations WHERE id = 277;
