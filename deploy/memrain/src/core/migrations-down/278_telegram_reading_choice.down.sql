-- 278_telegram_reading_choice.down.sql — undo migration 278.
--
--   bun run src/cli.ts apply-migrations --down 278 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 278_telegram_reading_choice.down.sql
--
-- The release before it reads VoiceNotes meetings and Telegram notes on one
-- choice, `voice`. A person who said yes to only one of the two has it off
-- after this: that release would read the other one as well.
--
-- The switches of the whole Memrain are not converted. This refuses while a
-- Telegram switch of its own is stored (either name, MEMRAIN_ or MEMEX_).
-- Clearing it first is wrong: it would follow the VoiceNotes switch, and notes
-- somebody refused would be read. The safe order:
--   1. Set MEMRAIN_LOOPS_EXTRACT to 0, so nothing is read meanwhile.
--   2. Where VoiceNotes or Telegram is off, set MEMRAIN_LOOPS_EXTRACT_VOICE to
--      0: in the release before it stands for both.
--   3. Check it: memrain config get MEMRAIN_LOOPS_EXTRACT_VOICE.
--   4. Only then clear MEMRAIN_LOOPS_EXTRACT_TELEGRAM and
--      MEMEX_LOOPS_EXTRACT_TELEGRAM.
-- MEMRAIN_LOOPS_EXTRACT goes back to what it was once the release before runs.
-- The same order holds for switches set in the environment. The database
-- cannot see those; apply-migrations refuses for them, psql does not.
-- Refuses unless 278 is the latest migration.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 278 THEN
    RAISE EXCEPTION '278 down: migration 278 is not the latest applied migration';
  END IF;
  IF EXISTS (SELECT 1 FROM runtime_config WHERE key IN ('MEMRAIN_LOOPS_EXTRACT_TELEGRAM', 'MEMEX_LOOPS_EXTRACT_TELEGRAM')) THEN
    RAISE EXCEPTION '278 down: notes to the Telegram bot have a switch of their own, and the release before 278 has one, MEMRAIN_LOOPS_EXTRACT_VOICE, for them and VoiceNotes. In this order: 1. set MEMRAIN_LOOPS_EXTRACT to 0, so nothing is read; 2. if either is off, set MEMRAIN_LOOPS_EXTRACT_VOICE to 0; 3. Check with memrain config get MEMRAIN_LOOPS_EXTRACT_VOICE; 4. only then clear MEMRAIN_LOOPS_EXTRACT_TELEGRAM and MEMEX_LOOPS_EXTRACT_TELEGRAM';
  END IF;
END
$down$;

UPDATE person_reading SET promise_kinds = array_remove(promise_kinds, 'voice')
 WHERE 'voice' = ANY(promise_kinds) AND NOT 'telegram' = ANY(promise_kinds);
UPDATE person_reading SET promise_kinds = array_remove(promise_kinds, 'telegram') WHERE 'telegram' = ANY(promise_kinds);
ALTER TABLE person_reading DROP CONSTRAINT IF EXISTS person_reading_promise_kinds_check;
ALTER TABLE person_reading ADD CONSTRAINT person_reading_promise_kinds_check
  CHECK (promise_kinds <@ ARRAY['mail', 'meeting', 'voice', 'chat', 'note', 'file']::text[]);

DELETE FROM migrations WHERE id = 278;
