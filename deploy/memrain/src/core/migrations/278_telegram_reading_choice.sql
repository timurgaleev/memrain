-- 278_telegram_reading_choice.sql — notes sent to the Telegram bot get their own choice.
--
-- One choice, `voice`, covered the meetings VoiceNotes records and the notes a
-- person sends to the Telegram bot. They are different things, so `telegram`
-- is a kind of its own (core/loops/conversations.ts). What a person had
-- switched on stays on, and what was off stays off.
--
-- Changes: the check on person_reading.promise_kinds takes `telegram`; rows
-- with `voice` gain it. The brain's own switch is not copied: the environment
-- can override the stored one, which SQL cannot see, and the code follows
-- MEMRAIN_LOOPS_EXTRACT_VOICE while MEMRAIN_LOOPS_EXTRACT_TELEGRAM is unset.

ALTER TABLE person_reading DROP CONSTRAINT IF EXISTS person_reading_promise_kinds_check;
ALTER TABLE person_reading ADD CONSTRAINT person_reading_promise_kinds_check
  CHECK (promise_kinds <@ ARRAY['mail', 'meeting', 'voice', 'telegram', 'chat', 'note', 'file']::text[]);

UPDATE person_reading SET promise_kinds = array_append(promise_kinds, 'telegram')
 WHERE 'voice' = ANY(promise_kinds) AND NOT 'telegram' = ANY(promise_kinds);
