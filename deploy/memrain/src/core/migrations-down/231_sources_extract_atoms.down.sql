-- 231_sources_extract_atoms.down.sql — undo migration 231.
--
--   bun run src/cli.ts apply-migrations --down 231 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 231_sources_extract_atoms.down.sql
--
-- Drops sources.extract_atoms. It refuses while a source has it off: without
-- the column that source's documents go back to the model on the next run.
-- Turn it back on first (memrain sources extract-atoms <id> on). It also
-- refuses, and changes nothing, unless 231 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 231 THEN
    RAISE EXCEPTION '231 down: migration 231 is not the latest applied migration';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'sources' AND column_name = 'extract_atoms')
     AND EXISTS (SELECT 1 FROM sources WHERE extract_atoms = false) THEN
    RAISE EXCEPTION '231 down: a source has extract_atoms off and would go back to the model; run memrain sources extract-atoms <id> on first';
  END IF;
END
$down$;

ALTER TABLE sources DROP COLUMN IF EXISTS extract_atoms;

DELETE FROM migrations WHERE id = 231;
