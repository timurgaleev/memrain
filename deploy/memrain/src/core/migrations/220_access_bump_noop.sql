-- 220_access_bump_noop.sql — access_state.revision moves only on a real change.
--
-- 218's access triggers fired on every UPDATE of a watched table (or of a
-- watched column), value changed or not: Postgres runs an `UPDATE OF col`
-- trigger whenever col is in the SET list. The boot code-source registration
-- (an upsert that sets sources.kind to the kind it already has) bumped the
-- revision on every restart, dropping every cached read set and staling any
-- collections preview taken before it.
--
-- memrain_access_bump now takes the columns it watches as trigger arguments
-- (none = the whole row) and returns without a bump when an UPDATE leaves
-- them as they were. INSERT and DELETE always bump. The config trigger skips
-- an UPDATE that keeps the key and its value. Only the triggers that watch a
-- column list are recreated, now with that list as arguments; the whole-row
-- ones keep their definition and get the skip from the function.

CREATE OR REPLACE FUNCTION memrain_access_bump() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  o JSONB;
  n JSONB;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    o := to_jsonb(OLD);
    n := to_jsonb(NEW);
    IF TG_NARGS = 0 THEN
      IF o = n THEN RETURN NULL; END IF;
    ELSIF NOT EXISTS (SELECT 1 FROM unnest(TG_ARGV) AS c(col) WHERE o -> c.col IS DISTINCT FROM n -> c.col) THEN
      RETURN NULL;
    END IF;
  END IF;
  PERFORM memrain_access_bump_once();
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION memrain_access_bump_config() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  hit BOOLEAN := false;
  owner_moved BOOLEAN := false;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.key = NEW.key AND OLD.value IS NOT DISTINCT FROM NEW.value THEN
    RETURN NULL;
  END IF;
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
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_access_bump('status', 'personal_source_id');
DROP TRIGGER IF EXISTS memrain_access_member_handovers ON member_handovers;
CREATE CONSTRAINT TRIGGER memrain_access_member_handovers AFTER INSERT OR DELETE OR UPDATE OF state ON member_handovers
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_access_bump('state');
DROP TRIGGER IF EXISTS memrain_access_sources ON sources;
CREATE CONSTRAINT TRIGGER memrain_access_sources AFTER INSERT OR DELETE OR UPDATE OF collection_id, archived, owner_only, kind ON sources
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_access_bump('collection_id', 'archived', 'owner_only', 'kind');
DROP TRIGGER IF EXISTS memrain_access_access_tokens ON access_tokens;
CREATE CONSTRAINT TRIGGER memrain_access_access_tokens AFTER UPDATE OF member_id, revoked_at ON access_tokens
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_access_bump('member_id', 'revoked_at');
DROP TRIGGER IF EXISTS memrain_access_oauth_clients ON oauth_clients;
CREATE CONSTRAINT TRIGGER memrain_access_oauth_clients AFTER UPDATE OF member_id, deleted_at ON oauth_clients
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_access_bump('member_id', 'deleted_at');
DROP TRIGGER IF EXISTS memrain_access_oauth_enrollments ON oauth_enrollments;
CREATE CONSTRAINT TRIGGER memrain_access_oauth_enrollments AFTER UPDATE OF member_id, revoked_at ON oauth_enrollments
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_access_bump('member_id', 'revoked_at');
