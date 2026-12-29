-- 268_loop_extract_reader.down.sql — undo migration 268.
--
--   bun run src/cli.ts apply-migrations --down 268 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 268_loop_extract_reader.down.sql
--
-- Drops the three columns. What was read stays read; the owner's speaker
-- labels are gone, and after a second upgrade are asked for again.
-- Refuses unless 268 is the latest migration.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 268 THEN
    RAISE EXCEPTION '268 down: migration 268 is not the latest applied migration';
  END IF;
END
$down$;

ALTER TABLE loop_extract_scans DROP COLUMN IF EXISTS reader;
ALTER TABLE loop_extract_scans DROP COLUMN IF EXISTS owner_labels;
ALTER TABLE loop_extract_scans DROP COLUMN IF EXISTS owner_hash;

DELETE FROM migrations WHERE id = 268;
