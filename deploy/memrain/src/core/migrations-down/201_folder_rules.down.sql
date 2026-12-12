-- 201_folder_rules.down.sql — undo migration 201.
--
--   bun run src/cli.ts apply-migrations --down 201 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 201_folder_rules.down.sql
--
-- Drops the folder rules, their pending changes, revisions and audit, the
-- recorded inputs of model-written rows, and the read-time functions. Roll
-- the code back first: a build that enforces folder rules calls these
-- functions on every restricted read. Every rule is lost; a later forward run
-- starts with none, so nothing is restricted by folder until rules are added
-- again. It refuses, and changes nothing, unless 201 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 201 THEN
    RAISE EXCEPTION '201 down: migration 201 is not the latest applied migration';
  END IF;
END
$down$;

DROP FUNCTION IF EXISTS memrain_doc_denied(TEXT, TEXT, TEXT[]);
DROP FUNCTION IF EXISTS memrain_folder_row_denied(TEXT, TEXT, TEXT[]);
DROP FUNCTION IF EXISTS memrain_lineage_folder_denied(TEXT, TEXT, TEXT[]);
DROP FUNCTION IF EXISTS memrain_event_folder_denied(BIGINT, TEXT[]);
DROP FUNCTION IF EXISTS memrain_fact_folder_denied(BIGINT, TEXT[]);
DROP FUNCTION IF EXISTS memrain_chunk_denied(TEXT, TEXT[]);
DROP FUNCTION IF EXISTS memrain_ref_tree_denied(TEXT, TEXT[]);
DROP FUNCTION IF EXISTS memrain_page_tree_denied(TEXT, TEXT[]);
DROP FUNCTION IF EXISTS memrain_page_inputs_place_denied(TEXT, TEXT[]);
DROP FUNCTION IF EXISTS memrain_page_inputs(TEXT);
DROP FUNCTION IF EXISTS memrain_event_pages(BIGINT);
DROP FUNCTION IF EXISTS memrain_event_place_denied(BIGINT, TEXT[]);
DROP FUNCTION IF EXISTS memrain_fact_pages(BIGINT);
DROP FUNCTION IF EXISTS memrain_fact_place_denied(BIGINT, TEXT[]);
DROP FUNCTION IF EXISTS memrain_chunk_pages(TEXT);
DROP FUNCTION IF EXISTS memrain_chunk_place_denied(TEXT, TEXT[]);
DROP FUNCTION IF EXISTS memrain_model_page_unvouched(TEXT, TEXT[]);
DROP FUNCTION IF EXISTS memrain_written_externally(TEXT, TEXT);
DROP FUNCTION IF EXISTS memrain_ref_denied(TEXT, TEXT[]);
DROP FUNCTION IF EXISTS memrain_ref_pages(TEXT);
DROP FUNCTION IF EXISTS memrain_doc_slug(TEXT, TEXT);
DROP FUNCTION IF EXISTS memrain_slug_denied(TEXT, TEXT, TEXT[]);
DROP FUNCTION IF EXISTS memrain_folder_rules_revision();
DROP FUNCTION IF EXISTS memrain_folder_rules_active();

DROP TABLE IF EXISTS derived_origin_refs;
DROP TABLE IF EXISTS access_rule_audit;
DROP TABLE IF EXISTS access_rule_revisions;
DROP TABLE IF EXISTS access_rule_pending;
DROP TABLE IF EXISTS access_rules;

DELETE FROM config WHERE key IN ('access.folder_rules_enabled', 'access.owner_reads_restricted');
DELETE FROM migrations WHERE id = 201;
