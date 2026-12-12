-- 219_connect_placement.down.sql — undo migration 219.
--
--   bun run src/cli.ts apply-migrations --down 219 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 219_connect_placement.down.sql
--
-- Roll the code back first. A connect started with a placement and finished
-- after the rollback connects without placing; its source stays where it was.
-- It refuses unless 219 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 219 THEN
    RAISE EXCEPTION '219 down: migration 219 is not the latest applied migration';
  END IF;
END
$down$;

ALTER TABLE connector_oauth_states DROP CONSTRAINT IF EXISTS connector_oauth_states_placement;
ALTER TABLE connector_oauth_states DROP COLUMN IF EXISTS place_step_up;
ALTER TABLE connector_oauth_states DROP COLUMN IF EXISTS place_expected_revision;
ALTER TABLE connector_oauth_states DROP COLUMN IF EXISTS place_collection_id;

DELETE FROM migrations WHERE id = 219;
