-- 273_app_session_confirm.down.sql — undo migration 273.
--
--   bun run src/cli.ts apply-migrations --down 273 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 273_app_session_confirm.down.sql
--
-- Drops both columns. Nobody is signed out.
-- Refuses unless 273 is the latest migration.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 273 THEN
    RAISE EXCEPTION '273 down: migration 273 is not the latest applied migration';
  END IF;
END
$down$;

ALTER TABLE member_web_sessions DROP COLUMN IF EXISTS confirmed_until;
ALTER TABLE member_web_sessions DROP COLUMN IF EXISTS confirm_hash;

DELETE FROM migrations WHERE id = 273;
