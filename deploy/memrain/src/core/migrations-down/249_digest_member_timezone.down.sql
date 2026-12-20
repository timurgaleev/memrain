-- 249_digest_member_timezone.down.sql — undo migration 249.
--
--   bun run src/cli.ts apply-migrations --down 249 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 249_digest_member_timezone.down.sql
--
-- Drops each member's own digest time zone: every member's digest follows the
-- brain's zone again, and the release before sends it at 07:00 Europe/Berlin.
-- Refuses unless 249 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 249 THEN
    RAISE EXCEPTION '249 down: migration 249 is not the latest applied migration';
  END IF;
END
$down$;

ALTER TABLE members DROP COLUMN IF EXISTS digest_timezone;

DELETE FROM migrations WHERE id = 249;
