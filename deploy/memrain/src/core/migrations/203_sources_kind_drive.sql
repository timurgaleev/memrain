-- 203_sources_kind_drive.sql — the `drive` source kind.
--
-- A drive source holds the files a connector mirrors from a cloud drive
-- (Google Drive): one page per file, read-only. Whoever can share a file
-- with the connected account can put text into it, so it is outside text
-- like mail and calendars: memrain_write_trust_tier stamps its pages
-- `external`, as the read side (core/trust-tier.ts EXTERNAL_SOURCE_KINDS)
-- already ranks them.
--
-- Same replace-the-CHECK pattern as migrations 012, 113, 151 and 202.

ALTER TABLE sources
  DROP CONSTRAINT IF EXISTS sources_kind_check;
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
