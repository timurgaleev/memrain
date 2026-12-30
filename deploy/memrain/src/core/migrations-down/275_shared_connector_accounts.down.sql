-- 275_shared_connector_accounts.down.sql — undo migration 275.
--
--   bun run src/cli.ts apply-migrations --down 275 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 275_shared_connector_accounts.down.sql
--
-- Which accounts were marked as the organisation's is forgotten. No account,
-- page or access changes. Refuses unless 275 is the latest migration.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 275 THEN
    RAISE EXCEPTION '275 down: migration 275 is not the latest applied migration';
  END IF;
END
$down$;

ALTER TABLE connector_oauth_states DROP COLUMN IF EXISTS shared;
ALTER TABLE connector_accounts DROP COLUMN IF EXISTS shared;

DELETE FROM migrations WHERE id = 275;
