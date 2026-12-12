-- 203_sources_kind_drive.down.sql — undo migration 203.
--
--   bun run src/cli.ts apply-migrations --down 203 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 203_sources_kind_drive.down.sql
--
-- Takes `drive` out of the source kinds and restores the trust-tier function
-- of migration 158. Roll the code back first. It refuses, and changes
-- nothing, while a drive source exists (disconnect it and remove the source
-- before rolling back) or unless 203 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
LOCK TABLE sources IN ACCESS EXCLUSIVE MODE;

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 203 THEN
    RAISE EXCEPTION '203 down: migration 203 is not the latest applied migration';
  END IF;
  IF EXISTS (SELECT 1 FROM sources WHERE kind = 'drive') THEN
    RAISE EXCEPTION '203 down: a drive source exists; remove it before rolling back';
  END IF;
END
$down$;

CREATE OR REPLACE FUNCTION memrain_write_trust_tier(principal TEXT, target_source TEXT)
RETURNS TEXT
LANGUAGE sql STABLE
SET search_path = pg_catalog, public AS $fn$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM sources s WHERE s.id = target_source
                 AND s.kind IN ('github', 'mailbox', 'calendar', 'webhook', 'chat', 'meeting')) THEN 'external'
    WHEN principal IS NULL OR principal IN ('', 'operator') THEN 'owner'
    WHEN principal LIKE 'member:%' THEN 'member'
    ELSE 'agent'
  END
$fn$;

ALTER TABLE sources
  DROP CONSTRAINT sources_kind_check;
ALTER TABLE sources
  ADD CONSTRAINT sources_kind_check
    CHECK (kind IN (
      'vault',
      'memory',
      'webhook',
      'mailbox',
      'calendar',
      'transcript',
      'code',
      'github',
      'chat',
      'meeting',
      'folder',
      'other'
    ));
DELETE FROM migrations WHERE id = 203;
