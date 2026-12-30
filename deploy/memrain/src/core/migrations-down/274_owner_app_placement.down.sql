-- 274_owner_app_placement.down.sql — undo migration 274.
--
--   bun run src/cli.ts apply-migrations --down 274 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 274_owner_app_placement.down.sql
--
-- Restores the narrower CHECK of migration 219. The sign-ins at a provider the
-- owner started in /app and that still hold a placement are dropped (they live
-- ten minutes): the owner starts that connect again. No account changes.
-- Refuses unless 274 is the latest migration.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 274 THEN
    RAISE EXCEPTION '274 down: migration 274 is not the latest applied migration';
  END IF;
END
$down$;

DELETE FROM connector_oauth_states WHERE admin_session_hash IS NULL AND place_expected_revision IS NOT NULL;
ALTER TABLE connector_oauth_states DROP CONSTRAINT IF EXISTS connector_oauth_states_placement;
ALTER TABLE connector_oauth_states ADD CONSTRAINT connector_oauth_states_placement
  CHECK ((place_collection_id IS NULL OR place_expected_revision IS NOT NULL)
     AND (place_expected_revision IS NULL OR admin_session_hash IS NOT NULL));

DELETE FROM migrations WHERE id = 274;
