-- 278_telegram_reading_choice.down.sql — undo migration 278.
--
--   bun run src/cli.ts apply-migrations --down 278 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 278_telegram_reading_choice.down.sql
--
-- The release before it reads VoiceNotes meetings and Telegram notes on one
-- choice, `voice`, which stays as it is; a separate choice for Telegram is
-- forgotten. A stored MEMRAIN_LOOPS_EXTRACT_TELEGRAM is left and not read.
-- Refuses unless 278 is the latest migration.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 278 THEN
    RAISE EXCEPTION '278 down: migration 278 is not the latest applied migration';
  END IF;
END
$down$;

UPDATE person_reading SET promise_kinds = array_remove(promise_kinds, 'telegram') WHERE 'telegram' = ANY(promise_kinds);
ALTER TABLE person_reading DROP CONSTRAINT IF EXISTS person_reading_promise_kinds_check;
ALTER TABLE person_reading ADD CONSTRAINT person_reading_promise_kinds_check
  CHECK (promise_kinds <@ ARRAY['mail', 'meeting', 'voice', 'chat', 'note', 'file']::text[]);

DELETE FROM migrations WHERE id = 278;
