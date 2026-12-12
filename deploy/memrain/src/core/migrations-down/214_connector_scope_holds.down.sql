-- 214_connector_scope_holds.down.sql — undo migration 214.
--
--   bun run src/cli.ts apply-migrations --down 214 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 214_connector_scope_holds.down.sql
--
-- Roll the code back first. Holds a scope change made stay held as ordinary
-- mass-delete holds, which the account's confirm or reject still settles. It
-- refuses unless 214 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 214 THEN
    RAISE EXCEPTION '214 down: migration 214 is not the latest applied migration';
  END IF;
END
$down$;

ALTER TABLE connector_items DROP COLUMN IF EXISTS scope_revision;

DELETE FROM migrations WHERE id = 214;
