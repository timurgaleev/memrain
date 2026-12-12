-- 204_webhook_tokens.down.sql — undo migration 204.
--
--   bun run src/cli.ts apply-migrations --down 204 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 204_webhook_tokens.down.sql
--
-- Drops the webhook URL hashes and the per-record event order. Roll the code
-- back first. Every webhook URL stops working; generate a new one after
-- migrating forward again. The pages the webhooks wrote are kept. It refuses
-- unless 204 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 204 THEN
    RAISE EXCEPTION '204 down: migration 204 is not the latest applied migration';
  END IF;
END
$down$;

DROP TABLE IF EXISTS webhook_recordings;
DROP TABLE IF EXISTS webhook_tokens;
DELETE FROM migrations WHERE id = 204;
