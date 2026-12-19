-- 239_agent_onboarding.down.sql — undo migration 239.
--
--   bun run src/cli.ts apply-migrations --down 239 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 239_agent_onboarding.down.sql
--
-- Drops the owner's job-proposal answers and the first-session state. Nothing
-- else changes; after a re-apply declined jobs are offered again and the
-- suggestion may show for up to three more sessions on a young brain.
-- It refuses, and changes nothing, unless 239 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 239 THEN
    RAISE EXCEPTION '239 down: migration 239 is not the latest applied migration';
  END IF;
END
$down$;

DROP TABLE IF EXISTS agent_onboarding;

DELETE FROM migrations WHERE id = 239;
