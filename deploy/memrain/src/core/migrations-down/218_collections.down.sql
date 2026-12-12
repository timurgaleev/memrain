-- 218_collections.down.sql — undo migration 218.
--
--   bun run src/cli.ts apply-migrations --down 218 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 218_collections.down.sql
--
-- Back to per-credential source lists only. Roll the code back first. The
-- collections, their grants, the credential scopes, every placement and the
-- collection audit are dropped; the legacy lists were never touched, so reads
-- are unchanged. It refuses, and changes nothing, while the brain reads
-- through collections (roll the switch back first: memrain collections
-- rollback), and unless 218 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 218 THEN
    RAISE EXCEPTION '218 down: migration 218 is not the latest applied migration';
  END IF;
  IF EXISTS (SELECT 1 FROM access_state WHERE model = 'collections') THEN
    RAISE EXCEPTION '218 down: the brain reads through collections; roll the switch back to legacy first';
  END IF;
END
$down$;

DROP TRIGGER IF EXISTS memrain_collection_rebind ON oauth_enrollments;
DROP TRIGGER IF EXISTS memrain_collection_rebind ON oauth_clients;
DROP TRIGGER IF EXISTS memrain_collection_rebind ON access_tokens;
DROP TRIGGER IF EXISTS memrain_collection_guard_grant ON collection_grants;
DROP TRIGGER IF EXISTS memrain_collection_holder_handovers ON member_handovers;
DROP TRIGGER IF EXISTS memrain_collection_holder_members ON members;
DROP TRIGGER IF EXISTS memrain_collection_holder_member_sources ON member_sources;
DROP TRIGGER IF EXISTS memrain_collection_guard_source ON sources;
DROP TRIGGER IF EXISTS memrain_collection_group_gone ON groups;
DROP TRIGGER IF EXISTS memrain_access_config ON config;
DROP TRIGGER IF EXISTS memrain_access_oauth_enrollments ON oauth_enrollments;
DROP TRIGGER IF EXISTS memrain_access_oauth_clients ON oauth_clients;
DROP TRIGGER IF EXISTS memrain_access_access_tokens ON access_tokens;
DROP TRIGGER IF EXISTS memrain_access_sources ON sources;
DROP TRIGGER IF EXISTS memrain_access_member_handovers ON member_handovers;
DROP TRIGGER IF EXISTS memrain_access_members ON members;
DROP TRIGGER IF EXISTS memrain_access_member_sources ON member_sources;
DROP TRIGGER IF EXISTS memrain_access_group_members ON group_members;

DROP INDEX IF EXISTS sources_collection_idx;
ALTER TABLE sources DROP COLUMN IF EXISTS collection_id;
DROP TABLE IF EXISTS collection_audit;
DROP TABLE IF EXISTS access_state;
DROP TABLE IF EXISTS credential_scopes;
DROP TABLE IF EXISTS collection_grants;
DROP TABLE IF EXISTS collections;

DROP FUNCTION IF EXISTS memrain_collection_guard_grant();
DROP FUNCTION IF EXISTS memrain_collection_guard_personal();
DROP FUNCTION IF EXISTS memrain_collection_rebind();
DROP FUNCTION IF EXISTS memrain_collection_holder_check();
DROP FUNCTION IF EXISTS memrain_collection_guard_source();
DROP FUNCTION IF EXISTS memrain_check_placement(TEXT, TEXT);
DROP FUNCTION IF EXISTS memrain_source_holders(TEXT);
DROP FUNCTION IF EXISTS memrain_collection_group_gone();
DROP FUNCTION IF EXISTS memrain_access_bump_config();
DROP FUNCTION IF EXISTS memrain_access_bump();
DROP FUNCTION IF EXISTS memrain_access_bump_once();

DELETE FROM migrations WHERE id = 218;
