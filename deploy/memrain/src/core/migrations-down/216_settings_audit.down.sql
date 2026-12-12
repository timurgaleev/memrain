-- 216_settings_audit.down.sql — undo migration 216.
--
--   bun run src/cli.ts apply-migrations --down 216 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 216_settings_audit.down.sql
--
-- Drops the settings audit trail and the revision counter, and the revision
-- column on runtime_config. The stored settings themselves stay. Roll the
-- code back first. It refuses unless 216 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 216 THEN
    RAISE EXCEPTION '216 down: migration 216 is not the latest applied migration';
  END IF;
END
$down$;

DROP TABLE IF EXISTS settings_audit;
DROP TABLE IF EXISTS runtime_config_revision;
ALTER TABLE runtime_config DROP COLUMN IF EXISTS revision;

DELETE FROM migrations WHERE id = 216;
