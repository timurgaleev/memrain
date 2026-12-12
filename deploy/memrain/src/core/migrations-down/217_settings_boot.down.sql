-- 217_settings_boot.down.sql — undo migration 217.
--
--   bun run src/cli.ts apply-migrations --down 217 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 217_settings_boot.down.sql
--
-- Drops the safe-boot bookkeeping. Stored settings and their audit stay.
-- Roll the code back first. It refuses unless 217 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 217 THEN
    RAISE EXCEPTION '217 down: migration 217 is not the latest applied migration';
  END IF;
END
$down$;

DROP TABLE IF EXISTS settings_boot;

DELETE FROM migrations WHERE id = 217;
