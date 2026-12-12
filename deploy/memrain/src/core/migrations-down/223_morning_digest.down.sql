-- 223_morning_digest.down.sql — undo migration 223.
--
--   bun run src/cli.ts apply-migrations --down 223 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 223_morning_digest.down.sql
--
-- Drops the delivery record and both digest switches: every member's opt-in
-- and the owner's opt-out are lost, and the release before has no digest to
-- send. Refuses unless 223 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 223 THEN
    RAISE EXCEPTION '223 down: migration 223 is not the latest applied migration';
  END IF;
END
$down$;

DROP TABLE IF EXISTS digest_deliveries;
ALTER TABLE telegram_bot DROP COLUMN IF EXISTS owner_digest;
ALTER TABLE members DROP COLUMN IF EXISTS digest_opt_in;

DELETE FROM migrations WHERE id = 223;
