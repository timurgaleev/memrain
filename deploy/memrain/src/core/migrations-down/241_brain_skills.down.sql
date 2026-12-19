-- 241_brain_skills.down.sql — undo migration 241.
--
--   bun run src/cli.ts apply-migrations --down 241 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 241_brain_skills.down.sql
--
-- Drops every agent-written skill and all its versions; the shipped skill
-- pack is untouched. Export them first if they matter (skills_manage list,
-- then get_skill per name). It refuses, and changes nothing, unless 241 is
-- the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 241 THEN
    RAISE EXCEPTION '241 down: migration 241 is not the latest applied migration';
  END IF;
END
$down$;

DROP TABLE IF EXISTS brain_skills;

DELETE FROM migrations WHERE id = 241;
