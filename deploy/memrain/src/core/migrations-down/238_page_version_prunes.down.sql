-- 238_page_version_prunes.down.sql — undo migration 238.
--
--   bun run src/cli.ts apply-migrations --down 238 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 238_page_version_prunes.down.sql
--
-- Drops the record of past version history prunes and the content hashes of
-- pruned versions. Pruned versions stay pruned (their export files are the
-- undo); `memrain doctor` then reports no prunes, and a later purge of such a
-- page tombstones only the versions still stored. It refuses, and changes nothing, unless 238 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 238 THEN
    RAISE EXCEPTION '238 down: migration 238 is not the latest applied migration';
  END IF;
END
$down$;

DROP TABLE IF EXISTS page_version_pruned_hashes;
DROP TABLE IF EXISTS page_version_prunes;

DELETE FROM migrations WHERE id = 238;
