-- 212_webhook_tokens_people.down.sql — undo migration 212.
--
--   bun run src/cli.ts apply-migrations --down 212 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 212_webhook_tokens_people.down.sql
--
-- Back to one webhook URL per integration, the owner's. Roll the code back
-- first. Every member's URL is deleted and stops working at once; the owner's
-- stays as it was. The pages members' URLs wrote are kept. It refuses unless
-- 212 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 212 THEN
    RAISE EXCEPTION '212 down: migration 212 is not the latest applied migration';
  END IF;
END
$down$;

DELETE FROM webhook_tokens WHERE member_id IS NOT NULL;
ALTER TABLE webhook_tokens DROP CONSTRAINT IF EXISTS webhook_tokens_person_pkey;
ALTER TABLE webhook_tokens DROP CONSTRAINT IF EXISTS webhook_tokens_owner_212;
DROP INDEX IF EXISTS webhook_tokens_member_idx;
ALTER TABLE webhook_tokens DROP COLUMN IF EXISTS owner_key;
ALTER TABLE webhook_tokens DROP COLUMN IF EXISTS member_id;
ALTER TABLE webhook_tokens ADD CONSTRAINT webhook_tokens_pkey PRIMARY KEY (integration);
DELETE FROM migrations WHERE id = 212;
