-- 248_telegram_digest_actions.down.sql — undo migration 248.
--
--   bun run src/cli.ts apply-migrations --down 248 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 248_telegram_digest_actions.down.sql
--
-- Drops the digest's message id and item list and the Undo record: buttons
-- and replies on digests sent before stop acting. Loops closed from Telegram
-- stay closed but are handed to codes the release before knows, so nothing
-- stays hidden there: `owner_not_needed` becomes `not_reply_needed`, which
-- that release's `memrain waiting reopen` and loops_update reopen put back,
-- and `owner_done` becomes `owner`, as its own done. Refuses unless 248 is
-- the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 248 THEN
    RAISE EXCEPTION '248 down: migration 248 is not the latest applied migration';
  END IF;
END
$down$;

UPDATE open_loops SET closed_by = 'not_reply_needed' WHERE closed_by = 'owner_not_needed';
UPDATE open_loops SET closed_by = 'owner' WHERE closed_by = 'owner_done';

ALTER TABLE telegram_updates DROP COLUMN IF EXISTS undo_chat;
ALTER TABLE telegram_updates DROP COLUMN IF EXISTS undo_loops;
DROP INDEX IF EXISTS digest_deliveries_message_idx;
ALTER TABLE digest_deliveries DROP COLUMN IF EXISTS loop_ids;
ALTER TABLE digest_deliveries DROP COLUMN IF EXISTS message_id;

DELETE FROM migrations WHERE id = 248;
