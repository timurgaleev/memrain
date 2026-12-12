-- 218_collections.sql — collections of sources, credential scopes, and the
-- brain-wide access model switch.
--
-- A source belongs to at most one collection (sources.collection_id, NULL =
-- unplaced). A collection is granted to groups and to credentials
-- (collection_grants); a credential reads every open collection or only what
-- it is granted (credential_scopes). access_state holds the one brain-wide
-- switch: 'legacy' reads exactly as before this migration, and nothing here
-- reads these tables while it says so. The switch to 'collections' is a later
-- release's job; this migration writes only the access_state row.
--
-- access_state.revision moves once, at commit, in every transaction that writes something
-- that can change who reads what (memrain_access_bump), so a read set cached
-- against a revision is never older than the credential row it rides on.
--
-- The database backstops the member rules the writers check first:
--   * a source a member holds sits in that member's personal collection or in
--     none; nothing else sits in a personal collection (memrain_check_placement,
--     immediately on sources, at commit on a holder change);
--   * a personal collection is never granted to a group, nor to a credential
--     bound to another member, nor to the owner's credentials unless
--     access.owner_reads_members is on.
-- "Holds" is the member-isolation rule (core/member-sources.ts heldSources):
-- a personal source not handed on, a member connector source, a source a
-- transfer handed to it; never the owner's own brain and never the owner.
--
-- The audit names a source in subject_source, not source_id, so the catalog
-- scans that delete a source's rows never reach the history.

CREATE TABLE IF NOT EXISTS collections (
  id                 TEXT PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9-]{0,71}$'),
  display_name       TEXT NOT NULL CHECK (length(btrim(display_name)) BETWEEN 1 AND 80),
  visibility         TEXT NOT NULL CHECK (visibility IN ('open', 'restricted')),
  personal_member_id TEXT UNIQUE REFERENCES members(id) ON DELETE RESTRICT,
  revision           INTEGER NOT NULL DEFAULT 1,
  actor              TEXT NOT NULL,
  via                TEXT NOT NULL CHECK (via IN ('cli', 'admin_api', 'app', 'migration')),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (personal_member_id IS NULL OR visibility = 'restricted')
);

ALTER TABLE sources ADD COLUMN IF NOT EXISTS collection_id TEXT REFERENCES collections(id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS sources_collection_idx ON sources (collection_id);

CREATE TABLE IF NOT EXISTS collection_grants (
  collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  grantee_kind  TEXT NOT NULL CHECK (grantee_kind IN ('group', 'token', 'client', 'enrollment')),
  grantee_id    TEXT NOT NULL CHECK (length(grantee_id) BETWEEN 1 AND 200),
  actor         TEXT NOT NULL,
  via           TEXT NOT NULL CHECK (via IN ('cli', 'admin_api', 'app', 'migration')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (collection_id, grantee_kind, grantee_id)
);
CREATE INDEX IF NOT EXISTS collection_grants_grantee_idx ON collection_grants (grantee_kind, grantee_id);

CREATE TABLE IF NOT EXISTS credential_scopes (
  credential_kind TEXT NOT NULL CHECK (credential_kind IN ('token', 'client', 'enrollment')),
  credential_id   TEXT NOT NULL CHECK (length(credential_id) BETWEEN 1 AND 200),
  mode            TEXT NOT NULL CHECK (mode IN ('all_open', 'selected')),
  actor           TEXT NOT NULL,
  via             TEXT NOT NULL CHECK (via IN ('cli', 'admin_api', 'app', 'migration')),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (credential_kind, credential_id)
);

CREATE TABLE IF NOT EXISTS access_state (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  model       TEXT NOT NULL DEFAULT 'legacy' CHECK (model IN ('legacy', 'collections')),
  revision    BIGINT NOT NULL DEFAULT 1,
  switched_at TIMESTAMPTZ,
  switched_by TEXT
);
INSERT INTO access_state (id) VALUES (1) ON CONFLICT DO NOTHING;

-- No foreign keys: the history outlives the rows it names.
CREATE TABLE IF NOT EXISTS collection_audit (
  id             BIGSERIAL PRIMARY KEY,
  action         TEXT NOT NULL,
  collection_id  TEXT,
  subject_source TEXT,
  grantee_kind   TEXT,
  grantee_id     TEXT,
  before         JSONB,
  after          JSONB,
  actor          TEXT NOT NULL,
  via            TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Revision bump
-- ---------------------------------------------------------------------------

-- Once per transaction, and only at commit (the triggers below are deferred): a long
-- transaction that touches an access input holds no lock on access_state until it ends,
-- so it neither queues other writers behind it nor deadlocks with them.
CREATE OR REPLACE FUNCTION memrain_access_bump_once() RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF current_setting('memrain.access_bumped', true) IS DISTINCT FROM txid_current()::text THEN
    PERFORM set_config('memrain.access_bumped', txid_current()::text, true);
    UPDATE access_state SET revision = revision + 1 WHERE id = 1;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION memrain_access_bump() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM memrain_access_bump_once();
  RETURN NULL;
END $$;

-- The two config rows the ceiling depends on: who the owner is, and whether the owner reads members.
-- A new owner changes who holds what (the owner holds nothing), so every placed source is checked again
-- at commit: a source the old owner kept in an open collection is now a member's, and the new owner's
-- personal collection is no longer anyone's to hold (core/brain-owner.ts settles both first).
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

DROP TRIGGER IF EXISTS memrain_access_collections ON collections;
CREATE CONSTRAINT TRIGGER memrain_access_collections AFTER INSERT OR UPDATE OR DELETE ON collections
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_access_bump();
DROP TRIGGER IF EXISTS memrain_access_collection_grants ON collection_grants;
CREATE CONSTRAINT TRIGGER memrain_access_collection_grants AFTER INSERT OR UPDATE OR DELETE ON collection_grants
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_access_bump();
DROP TRIGGER IF EXISTS memrain_access_credential_scopes ON credential_scopes;
CREATE CONSTRAINT TRIGGER memrain_access_credential_scopes AFTER INSERT OR UPDATE OR DELETE ON credential_scopes
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_access_bump();
DROP TRIGGER IF EXISTS memrain_access_group_members ON group_members;
CREATE CONSTRAINT TRIGGER memrain_access_group_members AFTER INSERT OR UPDATE OR DELETE ON group_members
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_access_bump();
DROP TRIGGER IF EXISTS memrain_access_member_sources ON member_sources;
CREATE CONSTRAINT TRIGGER memrain_access_member_sources AFTER INSERT OR UPDATE OR DELETE ON member_sources
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_access_bump();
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
DROP TRIGGER IF EXISTS memrain_access_config ON config;
CREATE CONSTRAINT TRIGGER memrain_access_config AFTER INSERT OR UPDATE OR DELETE ON config
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_access_bump_config();

-- A deleted group takes its collection grants along: a group recreated under the same id starts with none.
CREATE OR REPLACE FUNCTION memrain_collection_group_gone() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  DELETE FROM collection_grants WHERE grantee_kind = 'group' AND grantee_id = OLD.id;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS memrain_collection_group_gone ON groups;
CREATE TRIGGER memrain_collection_group_gone AFTER DELETE ON groups
  FOR EACH ROW EXECUTE FUNCTION memrain_collection_group_gone();

-- ---------------------------------------------------------------------------
-- Member guard
-- ---------------------------------------------------------------------------

-- The members (never the owner) who hold a source, sorted; empty for the owner's own brain.
CREATE OR REPLACE FUNCTION memrain_source_holders(src TEXT) RETURNS TEXT[]
LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  SELECT COALESCE(array_agg(DISTINCT h ORDER BY h), '{}'::text[]) FROM (
    SELECT m.id AS h FROM members m
     WHERE m.personal_source_id = src
       AND NOT EXISTS (SELECT 1 FROM member_handovers t
                        WHERE t.policy = 'transfer' AND t.state = 'applied'
                          AND t.personal_source_id = src AND t.recipient_member_id <> m.id)
    UNION
    SELECT ms.member_id FROM member_sources ms WHERE ms.source_id = src
    UNION
    SELECT t.recipient_member_id FROM member_handovers t
     WHERE t.personal_source_id = src AND t.policy = 'transfer' AND t.state = 'applied'
  ) held
  WHERE src <> 'default'
    AND h IS DISTINCT FROM (SELECT btrim(value) FROM config WHERE key = 'access.owner_member')
$$;

-- Raises unless `coll` may hold `src`: a held source only in its one holder's personal collection, nothing else in one.
CREATE OR REPLACE FUNCTION memrain_check_placement(src TEXT, coll TEXT) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public AS $$
DECLARE
  holders TEXT[];
  personal TEXT;
BEGIN
  IF coll IS NULL THEN RETURN; END IF;
  holders := memrain_source_holders(src);
  SELECT c.personal_member_id INTO personal FROM collections c WHERE c.id = coll;
  IF cardinality(holders) > 0 THEN
    IF cardinality(holders) <> 1 OR personal IS DISTINCT FROM holders[1] THEN
      RAISE EXCEPTION 'collection_guard: source % is held by member %, so it sits only in that member''s personal collection, not in %',
        src, array_to_string(holders, ', '), coll USING ERRCODE = 'check_violation';
    END IF;
  ELSIF personal IS NOT NULL THEN
    RAISE EXCEPTION 'collection_guard: collection % is personal to member %, and source % is not that member''s',
      coll, personal, src USING ERRCODE = 'check_violation';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION memrain_collection_guard_source() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.collection_id IS NOT DISTINCT FROM OLD.collection_id THEN RETURN NEW; END IF;
  PERFORM memrain_check_placement(NEW.id, NEW.collection_id);
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS memrain_collection_guard_source ON sources;
CREATE TRIGGER memrain_collection_guard_source BEFORE INSERT OR UPDATE OF collection_id ON sources
  FOR EACH ROW EXECUTE FUNCTION memrain_collection_guard_source();

-- A collection is personal to one member from its creation on: never made personal later, never unmade.
CREATE OR REPLACE FUNCTION memrain_collection_guard_personal() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.personal_member_id IS DISTINCT FROM OLD.personal_member_id THEN
    RAISE EXCEPTION 'collection_guard: collection % stays personal to % (it is never re-assigned)', OLD.id, COALESCE(OLD.personal_member_id, 'nobody')
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS memrain_collection_guard_personal ON collections;
CREATE TRIGGER memrain_collection_guard_personal BEFORE UPDATE OF personal_member_id ON collections
  FOR EACH ROW EXECUTE FUNCTION memrain_collection_guard_personal();

-- At commit, after a holder change: every source it touched still sits where the rule allows.
CREATE OR REPLACE FUNCTION memrain_collection_holder_check() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  touched TEXT[];
  src TEXT;
BEGIN
  IF TG_TABLE_NAME = 'member_sources' THEN
    touched := ARRAY[NEW.source_id] || CASE WHEN TG_OP = 'UPDATE' THEN ARRAY[OLD.source_id] ELSE '{}'::text[] END;
  ELSE
    touched := ARRAY[NEW.personal_source_id] || CASE WHEN TG_OP = 'UPDATE' THEN ARRAY[OLD.personal_source_id] ELSE '{}'::text[] END;
  END IF;
  FOREACH src IN ARRAY touched LOOP
    IF src IS NOT NULL THEN
      PERFORM memrain_check_placement(src, (SELECT s.collection_id FROM sources s WHERE s.id = src));
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS memrain_collection_holder_member_sources ON member_sources;
CREATE CONSTRAINT TRIGGER memrain_collection_holder_member_sources AFTER INSERT OR UPDATE ON member_sources
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_collection_holder_check();
DROP TRIGGER IF EXISTS memrain_collection_holder_members ON members;
CREATE CONSTRAINT TRIGGER memrain_collection_holder_members AFTER INSERT OR UPDATE OF personal_source_id ON members
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_collection_holder_check();
DROP TRIGGER IF EXISTS memrain_collection_holder_handovers ON member_handovers;
CREATE CONSTRAINT TRIGGER memrain_collection_holder_handovers AFTER INSERT OR UPDATE OF state ON member_handovers
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION memrain_collection_holder_check();

-- A personal collection goes to its own member's credentials only, and to the owner's
-- (or an unbound one, which reads as the owner) only while access.owner_reads_members is on.
CREATE OR REPLACE FUNCTION memrain_collection_guard_grant() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  personal TEXT;
  owner_id TEXT;
  owner_reads BOOLEAN;
  bound TEXT;
  seen BOOLEAN := false;
BEGIN
  SELECT c.personal_member_id INTO personal FROM collections c WHERE c.id = NEW.collection_id;
  IF personal IS NULL THEN RETURN NEW; END IF;
  IF NEW.grantee_kind = 'group' THEN
    RAISE EXCEPTION 'collection_guard: collection % is personal to member % and is never granted to a group',
      NEW.collection_id, personal USING ERRCODE = 'check_violation';
  END IF;
  SELECT btrim(value) INTO owner_id FROM config WHERE key = 'access.owner_member';
  owner_reads := COALESCE((SELECT btrim(value) = '1' FROM config WHERE key = 'access.owner_reads_members'), false);
  FOR bound IN
    SELECT member_id FROM access_tokens WHERE NEW.grantee_kind = 'token' AND name = NEW.grantee_id AND revoked_at IS NULL
    UNION ALL
    SELECT member_id FROM oauth_clients WHERE NEW.grantee_kind = 'client' AND client_id = NEW.grantee_id AND deleted_at IS NULL
    UNION ALL
    SELECT member_id FROM oauth_enrollments WHERE NEW.grantee_kind = 'enrollment' AND id = NEW.grantee_id AND revoked_at IS NULL
  LOOP
    seen := true;
    IF bound IS NOT DISTINCT FROM personal THEN CONTINUE; END IF;
    IF (bound IS NULL OR bound = owner_id) AND owner_reads THEN CONTINUE; END IF;
    RAISE EXCEPTION 'collection_guard: collection % is personal to member %; % % is not that member''s',
      NEW.collection_id, personal, NEW.grantee_kind, NEW.grantee_id USING ERRCODE = 'check_violation';
  END LOOP;
  IF NOT seen THEN
    RAISE EXCEPTION 'collection_guard: no live % % to grant personal collection %', NEW.grantee_kind, NEW.grantee_id, NEW.collection_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
-- A credential rebound to another member keeps no grant of a personal collection that is not the new member's.
CREATE OR REPLACE FUNCTION memrain_collection_rebind() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  kind TEXT := CASE TG_TABLE_NAME WHEN 'access_tokens' THEN 'token' WHEN 'oauth_clients' THEN 'client' ELSE 'enrollment' END;
  cred TEXT := to_jsonb(NEW) ->> CASE TG_TABLE_NAME WHEN 'access_tokens' THEN 'name' WHEN 'oauth_clients' THEN 'client_id' ELSE 'id' END;
BEGIN
  IF NEW.member_id IS NOT DISTINCT FROM OLD.member_id THEN RETURN NULL; END IF;
  DELETE FROM collection_grants g USING collections c
   WHERE c.id = g.collection_id AND c.personal_member_id IS NOT NULL AND c.personal_member_id IS DISTINCT FROM NEW.member_id
     AND g.grantee_kind = kind AND g.grantee_id = cred;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS memrain_collection_rebind ON access_tokens;
CREATE TRIGGER memrain_collection_rebind AFTER UPDATE OF member_id ON access_tokens FOR EACH ROW EXECUTE FUNCTION memrain_collection_rebind();
DROP TRIGGER IF EXISTS memrain_collection_rebind ON oauth_clients;
CREATE TRIGGER memrain_collection_rebind AFTER UPDATE OF member_id ON oauth_clients FOR EACH ROW EXECUTE FUNCTION memrain_collection_rebind();
DROP TRIGGER IF EXISTS memrain_collection_rebind ON oauth_enrollments;
CREATE TRIGGER memrain_collection_rebind AFTER UPDATE OF member_id ON oauth_enrollments FOR EACH ROW EXECUTE FUNCTION memrain_collection_rebind();

DROP TRIGGER IF EXISTS memrain_collection_guard_grant ON collection_grants;
CREATE TRIGGER memrain_collection_guard_grant BEFORE INSERT OR UPDATE ON collection_grants
  FOR EACH ROW EXECUTE FUNCTION memrain_collection_guard_grant();
