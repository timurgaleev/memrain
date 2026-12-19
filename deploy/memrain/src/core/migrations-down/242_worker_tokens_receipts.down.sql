-- 242_worker_tokens_receipts.down.sql — undo migration 242.
--
--   bun run src/cli.ts apply-migrations --down 242 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 242_worker_tokens_receipts.down.sql
--
-- Revokes every worker token (a token on the lookup surface or with an
-- expiry), since the older schema can neither expire it nor hold its surface,
-- then drops the expiry column, restores the old tool_surface check and drops
-- the receipts. It refuses, and changes nothing, unless 242 is the latest
-- migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 242 THEN
    RAISE EXCEPTION '242 down: migration 242 is not the latest applied migration';
  END IF;
END
$down$;

UPDATE access_tokens SET revoked_at = now(), tool_surface = 'verbs'
 WHERE revoked_at IS NULL AND (tool_surface = 'lookup' OR expires_at IS NOT NULL);
UPDATE access_tokens SET tool_surface = 'verbs' WHERE tool_surface = 'lookup';
-- Fire the deferred triggers those updates queued, so the table can be altered in this transaction.
SET CONSTRAINTS ALL IMMEDIATE;

ALTER TABLE access_tokens DROP CONSTRAINT IF EXISTS access_tokens_tool_surface_chk;
ALTER TABLE access_tokens ADD CONSTRAINT access_tokens_tool_surface_chk
  CHECK (tool_surface IN ('full', 'starter', 'verbs'));
ALTER TABLE access_tokens DROP COLUMN IF EXISTS expires_at;

DROP TABLE IF EXISTS retrieval_receipts;

DELETE FROM migrations WHERE id = 242;
