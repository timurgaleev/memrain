-- 233_learned_items.down.sql — undo migration 233.
--
--   bun run src/cli.ts apply-migrations --down 233 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 233_learned_items.down.sql
--
-- Drops the learned note's pointers and the owner's keep/undo marks. Nothing
-- the note pointed at changes, and undos already made stay made; only the
-- record of what was kept is lost, so kept items show again after a re-apply.
-- It refuses, and changes nothing, unless 233 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 233 THEN
    RAISE EXCEPTION '233 down: migration 233 is not the latest applied migration';
  END IF;
END
$down$;

DROP TABLE IF EXISTS learned_items;

DELETE FROM migrations WHERE id = 233;
