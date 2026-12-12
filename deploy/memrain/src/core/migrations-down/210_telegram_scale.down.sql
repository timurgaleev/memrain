-- 210_telegram_scale.down.sql — undo migration 210.
--
--   bun run src/cli.ts apply-migrations --down 210 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 210_telegram_scale.down.sql
--
-- Drops the send leases, the purge indexes and the pending reply columns
-- (a reply waiting out a 429 is lost). Roll the code back first: the
-- code before 210 holds the chat's row across a send instead of a lease. It
-- refuses unless 210 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 210 THEN
    RAISE EXCEPTION '210 down: migration 210 is not the latest applied migration';
  END IF;
END
$down$;

DROP TABLE IF EXISTS telegram_send_leases;
ALTER TABLE telegram_updates DROP COLUMN IF EXISTS pending_reply;
ALTER TABLE telegram_updates DROP COLUMN IF EXISTS pending_lease;
DROP INDEX IF EXISTS telegram_chats_unconfirmed_expiry_idx;
DROP INDEX IF EXISTS telegram_link_codes_created_idx;
DELETE FROM migrations WHERE id = 210;
