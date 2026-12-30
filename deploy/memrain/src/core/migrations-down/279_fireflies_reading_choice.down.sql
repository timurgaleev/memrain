-- 279_fireflies_reading_choice.down.sql — undo migration 279.
--
--   bun run src/cli.ts apply-migrations --down 279 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 279_fireflies_reading_choice.down.sql
--
-- The release before it reads Teams and Fireflies meetings on one choice,
-- `meeting`. A person who said yes to only one of the two has it off after
-- this: that release would read the other one as well. Refuses while the brain
-- has a Fireflies switch of its own stored, for the same reason: reset it to
-- its default first (Admin, All settings). It then follows the meeting switch,
-- wherever that one is set, as in the release before. When
-- MEMRAIN_LOOPS_EXTRACT_FIREFLIES=0 is set in the environment instead, set
-- MEMRAIN_LOOPS_EXTRACT_MEETINGS=0 there before going back.
-- Refuses unless 279 is the latest migration.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 279 THEN
    RAISE EXCEPTION '279 down: migration 279 is not the latest applied migration';
  END IF;
  IF EXISTS (SELECT 1 FROM runtime_config WHERE key IN ('MEMRAIN_LOOPS_EXTRACT_FIREFLIES', 'MEMEX_LOOPS_EXTRACT_FIREFLIES')) THEN
    RAISE EXCEPTION '279 down: Fireflies meetings have a switch of their own, and the release before 279 has one for Teams and Fireflies; reset MEMRAIN_LOOPS_EXTRACT_FIREFLIES to its default first';
  END IF;
END
$down$;

UPDATE person_reading SET promise_kinds = array_remove(promise_kinds, 'meeting')
 WHERE 'meeting' = ANY(promise_kinds) AND NOT 'fireflies' = ANY(promise_kinds);
UPDATE person_reading SET promise_kinds = array_remove(promise_kinds, 'fireflies') WHERE 'fireflies' = ANY(promise_kinds);
ALTER TABLE person_reading DROP CONSTRAINT IF EXISTS person_reading_promise_kinds_check;
ALTER TABLE person_reading ADD CONSTRAINT person_reading_promise_kinds_check
  CHECK (promise_kinds <@ ARRAY['mail', 'meeting', 'voice', 'telegram', 'chat', 'note', 'file']::text[]);

DELETE FROM migrations WHERE id = 279;
