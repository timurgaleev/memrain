-- 227_loops_reply_check.down.sql — undo migration 227.
--
--   bun run src/cli.ts apply-migrations --down 227 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 227_loops_reply_check.down.sql
--
-- Drops the reply verdict columns of open_loops. Loops the judge closed
-- (status 'dropped', closed_by 'not_reply_needed') are reopened first: without
-- the judge they are reply-owed loops again, and the next sweep closes any a
-- reply has answered meanwhile. Refuses unless 227 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 227 THEN
    RAISE EXCEPTION '227 down: migration 227 is not the latest applied migration';
  END IF;
END
$down$;

UPDATE open_loops SET status = 'open', closed_at = NULL, closed_by = NULL, updated_at = NOW()
 WHERE status = 'dropped' AND closed_by = 'not_reply_needed';

ALTER TABLE open_loops DROP COLUMN IF EXISTS reply_check;
ALTER TABLE open_loops DROP COLUMN IF EXISTS reply_check_key;
ALTER TABLE open_loops DROP COLUMN IF EXISTS reply_check_reason;
ALTER TABLE open_loops DROP COLUMN IF EXISTS reply_checked_at;

DELETE FROM migrations WHERE id = 227;
