-- 244_llm_batch.down.sql — undo migration 244.
--
--   bun run src/cli.ts apply-migrations --down 244 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 244_llm_batch.down.sql
--
-- Drops the batch lane's ledger. A batch still running at Bedrock is no longer
-- picked up: its answers are not applied and its spend hold expires with the
-- day. Turn MEMRAIN_BEDROCK_BATCH off and let open batches finish first. It
-- refuses, and changes nothing, unless 244 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 244 THEN
    RAISE EXCEPTION '244 down: migration 244 is not the latest applied migration';
  END IF;
END
$down$;

DROP TABLE IF EXISTS llm_batch_items;
DROP TABLE IF EXISTS llm_batch_jobs;

DELETE FROM migrations WHERE id = 244;
