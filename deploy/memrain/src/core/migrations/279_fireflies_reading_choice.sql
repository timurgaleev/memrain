-- 279_fireflies_reading_choice.sql — meetings from Fireflies get their own choice.
--
-- One choice, `meeting`, covered the transcripts of Teams and of Fireflies.
-- They are two services, so `fireflies` is a kind of its own
-- (core/loops/conversations.ts). What a person had switched on stays on, and
-- what was off stays off.
--
-- Changes: the check on person_reading.promise_kinds takes `fireflies`; rows
-- with `meeting` gain it. The brain's own switch is not copied: the environment
-- can override the stored one, which SQL cannot see, and the code follows
-- MEMRAIN_LOOPS_EXTRACT_MEETINGS while MEMRAIN_LOOPS_EXTRACT_FIREFLIES is unset.

ALTER TABLE person_reading DROP CONSTRAINT IF EXISTS person_reading_promise_kinds_check;
ALTER TABLE person_reading ADD CONSTRAINT person_reading_promise_kinds_check
  CHECK (promise_kinds <@ ARRAY['mail', 'meeting', 'fireflies', 'voice', 'telegram', 'chat', 'note', 'file']::text[]);

UPDATE person_reading SET promise_kinds = array_append(promise_kinds, 'fireflies')
 WHERE 'meeting' = ANY(promise_kinds) AND NOT 'fireflies' = ANY(promise_kinds);
