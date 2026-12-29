-- 270_open_loops_written.down.sql — undo migration 270.
--
--   bun run src/cli.ts apply-migrations --down 270 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 270_open_loops_written.down.sql
--
-- Deletes the items read out of notes and documents, which the release before
-- would never close, and forgets that the pages they came from were read: after
-- a second upgrade those are read, and paid for, again.
-- Refuses unless 270 is the latest migration.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 270 THEN
    RAISE EXCEPTION '270 down: migration 270 is not the latest applied migration';
  END IF;
END
$down$;

DELETE FROM loop_extract_scans x USING open_loops l
 WHERE l.kind IN ('note', 'file') AND x.source_id = l.source_id AND x.page_slug = l.page_slug;
DELETE FROM open_loops WHERE kind IN ('note', 'file');
ALTER TABLE open_loops DROP CONSTRAINT IF EXISTS open_loops_kind_check;
ALTER TABLE open_loops ADD CONSTRAINT open_loops_kind_check CHECK (kind IN ('mail', 'chat', 'calendar', 'meeting'));

DELETE FROM migrations WHERE id = 270;
