-- 220_access_bump_noop.down.sql — undo migration 220.
--
--   bun run src/cli.ts apply-migrations --down 220 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 220_access_bump_noop.down.sql
--
-- Back to 218's access triggers: an UPDATE that leaves a watched value as it
-- was bumps access_state.revision again (every restart drops the cached read
-- sets). No row changes. It refuses unless 220 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 220 THEN
    RAISE EXCEPTION '220 down: migration 220 is not the latest applied migration';
  END IF;
END
$down$;

CREATE OR REPLACE FUNCTION memrain_access_bump() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM memrain_access_bump_once();
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION memrain_access_bump_config() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  hit BOOLEAN := false;
  owner_moved BOOLEAN := false;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    IF OLD.key IN ('access.owner_reads_members', 'access.owner_member') THEN
      hit := true;
      owner_moved := OLD.key = 'access.owner_member';
    END IF;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    IF NEW.key IN ('access.owner_reads_members', 'access.owner_member') THEN
      hit := true;
      owner_moved := owner_moved OR NEW.key = 'access.owner_member';
    END IF;
  END IF;
  IF hit THEN PERFORM memrain_access_bump_once(); END IF;
  IF owner_moved THEN
    PERFORM memrain_check_placement(s.id, s.collection_id) FROM sources s WHERE s.collection_id IS NOT NULL;
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS memrain_access_members ON members;
CREATE CONSTRAINT TRIGGER memrain_access_members AFTER INSERT OR DELETE OR UPDATE OF status, personal_source_id ON members
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_access_bump();
DROP TRIGGER IF EXISTS memrain_access_member_handovers ON member_handovers;
CREATE CONSTRAINT TRIGGER memrain_access_member_handovers AFTER INSERT OR DELETE OR UPDATE OF state ON member_handovers
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_access_bump();
DROP TRIGGER IF EXISTS memrain_access_sources ON sources;
CREATE CONSTRAINT TRIGGER memrain_access_sources AFTER INSERT OR DELETE OR UPDATE OF collection_id, archived, owner_only, kind ON sources
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_access_bump();
DROP TRIGGER IF EXISTS memrain_access_access_tokens ON access_tokens;
CREATE CONSTRAINT TRIGGER memrain_access_access_tokens AFTER UPDATE OF member_id, revoked_at ON access_tokens
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_access_bump();
DROP TRIGGER IF EXISTS memrain_access_oauth_clients ON oauth_clients;
CREATE CONSTRAINT TRIGGER memrain_access_oauth_clients AFTER UPDATE OF member_id, deleted_at ON oauth_clients
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_access_bump();
DROP TRIGGER IF EXISTS memrain_access_oauth_enrollments ON oauth_enrollments;
CREATE CONSTRAINT TRIGGER memrain_access_oauth_enrollments AFTER UPDATE OF member_id, revoked_at ON oauth_enrollments
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_access_bump();

DELETE FROM migrations WHERE id = 220;
