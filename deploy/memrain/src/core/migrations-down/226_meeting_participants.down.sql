-- 226_meeting_participants.down.sql — undo migration 226.
--
--   bun run src/cli.ts apply-migrations --down 226 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 226_meeting_participants.down.sql
--
-- Refuses while any source is in participant mode: without the participant
-- term every meeting of that source would open to everyone the source is
-- shared with (run `memrain transcripts unshare <source>` first). Otherwise
-- drops the participant tables and restores the access functions of
-- migration 201. Refuses unless 226 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 226 THEN
    RAISE EXCEPTION '226 down: migration 226 is not the latest applied migration';
  END IF;
  IF to_regclass('meeting_participant_sources') IS NOT NULL AND EXISTS (SELECT 1 FROM meeting_participant_sources) THEN
    RAISE EXCEPTION '226 down: a source is in participant mode; run memrain transcripts unshare <source> first';
  END IF;
END
$down$;

CREATE OR REPLACE FUNCTION memrain_folder_rules_active() RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT btrim(c.value) = '1' FROM config c WHERE c.key = 'access.folder_rules_enabled'), false)
     AND EXISTS (SELECT 1 FROM access_rules)
$$;

CREATE OR REPLACE FUNCTION memrain_slug_denied(src TEXT, slug TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT $2 IS NOT NULL AND EXISTS (
    SELECT 1 FROM access_rules r
     WHERE r.source_id = COALESCE($1, 'default')
       AND CASE WHEN right(r.prefix, 1) = '/'
                THEN starts_with(lower($2), r.prefix) OR lower($2) = left(r.prefix, -1)
                ELSE lower($2) = r.prefix END
       AND NOT COALESCE(r.readers && $3, false))
$$;

CREATE OR REPLACE FUNCTION memrain_model_page_unvouched(slug TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT $1 IS NOT NULL
     AND EXISTS (SELECT 1 FROM page_versions v WHERE v.slug = $1
                  AND NOT memrain_written_externally(v.written_by, v.written_by_principal)
                  AND v.written_at > COALESCE((SELECT max(o.recorded_at) FROM derived_origin_refs o
                                                WHERE o.row_kind = 'page' AND o.row_id = $1), '-infinity'::timestamptz))
     AND EXISTS (SELECT 1 FROM pages p JOIN access_rules r
                   ON r.source_id = p.source_id
                   OR r.source_id IN (SELECT d.origin_source_id FROM derived_origins d WHERE d.row_kind = 'page' AND d.row_id = p.slug)
                  WHERE p.slug = $1 AND NOT COALESCE(r.readers && $2, false))
$$;

DROP TRIGGER IF EXISTS memrain_participant_write_guard ON page_versions;
DROP FUNCTION IF EXISTS memrain_participant_write_guard();
DROP TRIGGER IF EXISTS memrain_participants_members ON members;
DROP TRIGGER IF EXISTS memrain_participants_members_update ON members;
DROP TRIGGER IF EXISTS memrain_participants_accounts ON connector_accounts;
DROP TRIGGER IF EXISTS memrain_participants_accounts_update ON connector_accounts;
DROP FUNCTION IF EXISTS memrain_participants_member_changed();
DROP FUNCTION IF EXISTS memrain_participants_account_changed();
DROP FUNCTION IF EXISTS memrain_participants_unmatch(TEXT[], TEXT[]);
DROP FUNCTION IF EXISTS memrain_participant_denied(TEXT, TEXT, TEXT[]);
DROP TABLE IF EXISTS meeting_participants;
DROP TABLE IF EXISTS meeting_participant_sources;
DROP TABLE IF EXISTS meeting_participant_state;

DELETE FROM migrations WHERE id = 226;
