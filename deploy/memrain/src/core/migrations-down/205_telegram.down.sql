-- 205_telegram.down.sql — undo migration 205.
--
--   bun run src/cli.ts apply-migrations --down 205 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 205_telegram.down.sql
--
-- Drops the sealed bot token, the approved chats, the update dedupe and the
-- Telegram delivery state of notifications. Roll the code back first, and
-- point the bot's webhook elsewhere (docs/connectors/TELEGRAM.md, Rollback):
-- updates sent to Memrain are refused from here on. The chat threads the bot
-- answered in stay in the admin's Ask history. It refuses unless 205 is the
-- latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 205 THEN
    RAISE EXCEPTION '205 down: migration 205 is not the latest applied migration';
  END IF;
END
$down$;

DROP INDEX IF EXISTS notifications_telegram_due_idx;
ALTER TABLE notifications
  DROP COLUMN IF EXISTS telegram_state,
  DROP COLUMN IF EXISTS telegram_attempts,
  DROP COLUMN IF EXISTS telegram_next_at,
  DROP COLUMN IF EXISTS telegram_lease_until,
  DROP COLUMN IF EXISTS telegram_delivered_at,
  DROP COLUMN IF EXISTS telegram_error;
DROP TABLE IF EXISTS telegram_updates;
DROP TABLE IF EXISTS telegram_chats;
DROP TABLE IF EXISTS telegram_bot;
DELETE FROM migrations WHERE id = 205;
