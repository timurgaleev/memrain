-- 280_webhook_link_copy.down.sql — undo migration 280.
--
--   bun run src/cli.ts apply-migrations --down 280 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 280_webhook_link_copy.down.sql
--
-- Drops the sealed copies. Every link keeps working: it is checked against its
-- hash, which stays. Refuses unless 280 is the latest migration.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 280 THEN
    RAISE EXCEPTION '280 down: migration 280 is not the latest applied migration';
  END IF;
END
$down$;

ALTER TABLE webhook_tokens DROP CONSTRAINT IF EXISTS webhook_tokens_copy_280;
ALTER TABLE webhook_tokens DROP COLUMN IF EXISTS token_ciphertext;
ALTER TABLE webhook_tokens DROP COLUMN IF EXISTS token_nonce;
ALTER TABLE webhook_tokens DROP COLUMN IF EXISTS token_kek_id;

DELETE FROM migrations WHERE id = 280;
