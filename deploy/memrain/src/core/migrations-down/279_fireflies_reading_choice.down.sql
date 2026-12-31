-- 279_fireflies_reading_choice.down.sql — undo migration 279.
--
--   bun run src/cli.ts apply-migrations --down 279 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 279_fireflies_reading_choice.down.sql
--
-- The release before it reads Teams and Fireflies meetings on one choice,
-- `meeting`. A person who said yes to only one of the two has it off after
-- this: that release would read the other one as well.
--
-- The switches of the whole Memrain are not converted. This refuses while a
-- Fireflies switch of its own is stored (either name, MEMRAIN_ or MEMEX_).
-- Clearing it first is wrong: it would follow the meeting switch, and meetings
-- somebody refused would be read. The safe order:
--   1. Set MEMRAIN_LOOPS_EXTRACT to 0, so nothing is read meanwhile.
--   2. Where Teams or Fireflies is off, set MEMRAIN_LOOPS_EXTRACT_MEETINGS to
--      0: in the release before it stands for both.
--   3. Check it: memrain config get MEMRAIN_LOOPS_EXTRACT_MEETINGS.
--   4. Only then clear MEMRAIN_LOOPS_EXTRACT_FIREFLIES and
--      MEMEX_LOOPS_EXTRACT_FIREFLIES.
-- MEMRAIN_LOOPS_EXTRACT goes back to what it was once the release before runs.
-- The same order holds for switches set in the environment. The database
-- cannot see those; apply-migrations refuses for them, psql does not.
-- Refuses unless 279 is the latest migration.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 279 THEN
    RAISE EXCEPTION '279 down: migration 279 is not the latest applied migration';
  END IF;
  IF EXISTS (SELECT 1 FROM runtime_config WHERE key IN ('MEMRAIN_LOOPS_EXTRACT_FIREFLIES', 'MEMEX_LOOPS_EXTRACT_FIREFLIES')) THEN
    RAISE EXCEPTION '279 down: Fireflies meetings have a switch of their own, and the release before 279 has one, MEMRAIN_LOOPS_EXTRACT_MEETINGS, for Teams and Fireflies. In this order: 1. set MEMRAIN_LOOPS_EXTRACT to 0, so nothing is read; 2. if either is off, set MEMRAIN_LOOPS_EXTRACT_MEETINGS to 0; 3. check with memrain config get MEMRAIN_LOOPS_EXTRACT_MEETINGS; 4. only then clear MEMRAIN_LOOPS_EXTRACT_FIREFLIES and MEMEX_LOOPS_EXTRACT_FIREFLIES';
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
