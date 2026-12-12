-- 202_folder_sources.down.sql — undo migration 202.
--
--   bun run src/cli.ts apply-migrations --down 202 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 202_folder_sources.down.sql
--
-- Drops the folder sync state and takes `folder` out of the source kinds.
-- Roll the code back first. It refuses, and changes nothing, while a folder
-- source exists (remove it, and the pages it wrote, before rolling back) or
-- unless 202 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
LOCK TABLE sources IN ACCESS EXCLUSIVE MODE;

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 202 THEN
    RAISE EXCEPTION '202 down: migration 202 is not the latest applied migration';
  END IF;
  IF EXISTS (SELECT 1 FROM sources WHERE kind = 'folder') THEN
    RAISE EXCEPTION '202 down: a folder source exists; remove it before rolling back';
  END IF;
END
$down$;

DROP TABLE IF EXISTS folder_files;
DROP TABLE IF EXISTS folder_sources;

ALTER TABLE sources
  DROP CONSTRAINT sources_kind_check;
ALTER TABLE sources
  ADD CONSTRAINT sources_kind_check
    CHECK (kind IN (
      'vault',
      'memory',
      'webhook',
      'mailbox',
      'calendar',
      'transcript',
      'code',
      'github',
      'chat',
      'meeting',
      'other'
    ));
DELETE FROM migrations WHERE id = 202;
