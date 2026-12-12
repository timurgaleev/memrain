-- 213_member_work_sources.down.sql — undo migration 213.
--
--   bun run src/cli.ts apply-migrations --down 213 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 213_member_work_sources.down.sql
--
-- Back to members holding mail, calendar and files only, and to connect
-- states that always name a source. Roll the code back first. Pending admin
-- consent states are deleted; the consent recorded in config stays (it is
-- Microsoft's record, not ours). It refuses, and changes nothing, while a
-- member holds a chat, meeting or github source: disconnect its accounts and
-- remove the source first. It also refuses unless 213 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 213 THEN
    RAISE EXCEPTION '213 down: migration 213 is not the latest applied migration';
  END IF;
  IF EXISTS (SELECT 1 FROM member_sources WHERE kind NOT IN ('mailbox', 'calendar', 'drive')) THEN
    RAISE EXCEPTION '213 down: a member holds a chat, meeting or github source; remove it before rolling back';
  END IF;
END
$down$;

DELETE FROM connector_oauth_states WHERE source_id IS NULL;
ALTER TABLE connector_oauth_states DROP CONSTRAINT IF EXISTS connector_oauth_states_purpose_213;
ALTER TABLE connector_oauth_states DROP COLUMN IF EXISTS purpose;
ALTER TABLE connector_oauth_states ALTER COLUMN source_id SET NOT NULL;

ALTER TABLE member_sources DROP CONSTRAINT IF EXISTS member_sources_kind_check;
ALTER TABLE member_sources ADD CONSTRAINT member_sources_kind_check CHECK (kind IN ('mailbox', 'calendar', 'drive'));

DELETE FROM migrations WHERE id = 213;
