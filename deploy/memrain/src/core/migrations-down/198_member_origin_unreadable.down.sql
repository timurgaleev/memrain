-- 198_member_origin_unreadable.down.sql — undo migration 198.
--
--   bun run src/cli.ts apply-migrations --down 198 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 198_member_origin_unreadable.down.sql
--
-- Drops memrain_origin_unreadable. Roll the code back first: a build that
-- isolates members' private data calls it on every team-brain read. It
-- refuses, and changes nothing, unless 198 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 198 THEN
    RAISE EXCEPTION '198 down: migration 198 is not the latest applied migration';
  END IF;
END
$down$;

DROP FUNCTION IF EXISTS memrain_origin_unreadable(TEXT, TEXT, TEXT[]);

DELETE FROM migrations WHERE id = 198;
