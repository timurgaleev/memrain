-- 211_team_scale_indexes.down.sql — undo migration 211.
--
--   bun run src/cli.ts apply-migrations --down 211 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 211_team_scale_indexes.down.sql
--
-- Drops its indexes and the record of applied offboarding operations;
-- offboarding, the connect callback and the owner's page lookup still work,
-- reading more rows. It refuses unless 211 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 211 THEN
    RAISE EXCEPTION '211 down: migration 211 is not the latest applied migration';
  END IF;
END
$down$;

DROP INDEX IF EXISTS chunks_source_key_idx;
DROP INDEX IF EXISTS documents_source_key_idx;
DROP INDEX IF EXISTS entity_facts_source_key_idx;
DROP INDEX IF EXISTS timeline_events_source_key_idx;
DROP INDEX IF EXISTS links_source_key_idx;
DROP INDEX IF EXISTS ingest_log_source_key_idx;
DROP INDEX IF EXISTS tags_source_key_idx;
DROP INDEX IF EXISTS page_versions_source_key_idx;
DROP INDEX IF EXISTS page_aliases_source_key_idx;
DROP INDEX IF EXISTS write_gate_holds_source_key_idx;
DROP INDEX IF EXISTS derived_origins_origin_key_idx;
DROP INDEX IF EXISTS entity_facts_superseded_by_idx;
DROP INDEX IF EXISTS connector_accounts_provider_label_idx;
DROP INDEX IF EXISTS pages_live_person_idx;
DROP INDEX IF EXISTS jobs_member_offboard_open_idx;
DROP TABLE IF EXISTS member_offboard_operations;
DELETE FROM migrations WHERE id = 211;
