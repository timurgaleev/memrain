-- 234_contacts_source.down.sql — undo migration 234.
--
--   bun run src/cli.ts apply-migrations --down 234 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 234_contacts_source.down.sql
--
-- Takes `contacts` out of the source kinds, drops the owner-only trigger and
-- the identity reviews, and restores the trust-tier function of migration
-- 203. Roll the code back first. It refuses, and changes nothing, while a
-- contacts source exists (disconnect it and remove the source before rolling
-- back) or unless 234 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
LOCK TABLE sources IN ACCESS EXCLUSIVE MODE;

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 234 THEN
    RAISE EXCEPTION '234 down: migration 234 is not the latest applied migration';
  END IF;
  IF EXISTS (SELECT 1 FROM sources WHERE kind = 'contacts') THEN
    RAISE EXCEPTION '234 down: a contacts source exists; remove it before rolling back';
  END IF;
END
$down$;

DROP TABLE IF EXISTS contact_identity_reviews;
DROP TRIGGER IF EXISTS memrain_contacts_owner_only ON sources;
DROP FUNCTION IF EXISTS memrain_contacts_owner_only();

CREATE OR REPLACE FUNCTION memrain_write_trust_tier(principal TEXT, target_source TEXT)
RETURNS TEXT
LANGUAGE sql STABLE
SET search_path = pg_catalog, public AS $fn$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM sources s WHERE s.id = target_source
                 AND s.kind IN ('github', 'mailbox', 'calendar', 'webhook', 'chat', 'meeting', 'drive')) THEN 'external'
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
      'drive',
      'other'
    ));
DELETE FROM migrations WHERE id = 234;
