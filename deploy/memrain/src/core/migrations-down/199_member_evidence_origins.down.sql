-- 199_member_evidence_origins.down.sql — undo migration 199.
--
--   bun run src/cli.ts apply-migrations --down 199 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 199_member_evidence_origins.down.sql
--
-- Drops chat_answer_evidence and raw_data_origins. Roll the code back first.
-- After a later forward run, every answer stored meanwhile counts as one
-- with no evidence record (withheld on a team brain) and every raw payload
-- as one with no recorded origin (read by the operator and the owner only).
-- It refuses, and changes nothing, unless 199 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 199 THEN
    RAISE EXCEPTION '199 down: migration 199 is not the latest applied migration';
  END IF;
END
$down$;

DROP TABLE IF EXISTS raw_data_origins;
DROP TABLE IF EXISTS chat_answer_evidence;

DELETE FROM migrations WHERE id = 199;
