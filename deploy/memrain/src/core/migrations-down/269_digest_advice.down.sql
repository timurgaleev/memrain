-- 269_digest_advice.down.sql — undo migration 269.
--
--   bun run src/cli.ts apply-migrations --down 269 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 269_digest_advice.down.sql
--
-- Drops both tables: the stored advice and each person's switch for it. A
-- promise the advice brought back stays open until the freshness close.
-- Refuses unless 269 is the latest migration.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 269 THEN
    RAISE EXCEPTION '269 down: migration 269 is not the latest applied migration';
  END IF;
END
$down$;

DROP TABLE IF EXISTS digest_advice;
DROP TABLE IF EXISTS digest_advice_prefs;

DELETE FROM migrations WHERE id = 269;
