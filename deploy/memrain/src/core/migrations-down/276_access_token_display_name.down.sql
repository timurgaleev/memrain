-- 276_access_token_display_name.down.sql — undo migration 276.
--
--   bun run src/cli.ts apply-migrations --down 276 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 276_access_token_display_name.down.sql
--
-- The names people gave their keys are forgotten; the panels show each key's
-- technical name again. No key stops working. Refuses unless 276 is the latest
-- migration.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 276 THEN
    RAISE EXCEPTION '276 down: migration 276 is not the latest applied migration';
  END IF;
END
$down$;

ALTER TABLE access_tokens DROP COLUMN IF EXISTS display_name;

DELETE FROM migrations WHERE id = 276;
