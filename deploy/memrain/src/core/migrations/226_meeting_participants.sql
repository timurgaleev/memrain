-- 226_meeting_participants.sql — participant-only meeting sources
-- (core/meeting-participants.ts, `memrain transcripts share`).
--
-- A meeting source the operator puts in participant mode is read, meeting by
-- meeting, only by the members who were on that call, plus the owner (who
-- reads every meeting of the owner's account). Folder rules stay for folders:
-- one rule per meeting would write the whole rulebook again for every
-- meeting, serialise every sync with every rule change, and hold every late
-- joiner for a manual apply.
--
--   meeting_participant_sources  the sources in participant mode.
--   meeting_participants         one row per meeting (its contents page,
--                                `page_root`) and participant address: the
--                                address as an HMAC-SHA256 digest under a
--                                server key (never the address), and the one
--                                live member it names, when exactly one does.
--   meeting_participant_state    the digest key, sealed under the connector
--                                key, a revision every change bumps (part of
--                                the search cache key), and `rematch_due`
--                                (see the triggers below).
--
-- memrain_slug_denied gains a term, evaluated only for a source in
-- participant mode: a page there is denied unless the caller is the owner or
-- a member a participant row of its meeting names (the page itself, or for a
-- part `<root>/part-NNN`, its root). A page with no rows, a meeting whose
-- participants match no member, and anything else written into the source
-- are therefore read by the owner alone: closed by default. Folder rules on
-- the same source still apply on top. memrain_folder_rules_active() is now
-- also on while a source is in participant mode and the folder-rules switch
-- is on, so participant mode with no folder rule is still enforced. A
-- model-written page whose inputs are not recorded and that came from such a
-- source is denied to everyone but the owner.
--
-- Its down refuses while any source is in participant mode: dropping the
-- term would open every meeting to everyone the source is shared with.

CREATE TABLE IF NOT EXISTS meeting_participant_sources (
  source_id  TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
  enabled_by TEXT NOT NULL,
  enabled_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS meeting_participants (
  source_id    TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  page_root    TEXT NOT NULL CHECK (length(page_root) BETWEEN 1 AND 512 AND page_root = lower(page_root)),
  email_digest TEXT NOT NULL CHECK (email_digest ~ '^[0-9a-f]{64}$'),
  -- No foreign key: a member's removal clears its rows through the trigger below, and a re-match never waits on a
  -- member row another transaction holds.
  member_id    TEXT,
  PRIMARY KEY (source_id, page_root, email_digest)
);
CREATE INDEX IF NOT EXISTS meeting_participants_member_idx ON meeting_participants (source_id, page_root, member_id);
CREATE INDEX IF NOT EXISTS meeting_participants_by_member_idx ON meeting_participants (member_id, source_id) WHERE member_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS meeting_participants_digest_idx ON meeting_participants (email_digest);

CREATE TABLE IF NOT EXISTS meeting_participant_state (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  revision    BIGINT NOT NULL DEFAULT 0,
  rematch_due BOOLEAN NOT NULL DEFAULT false,
  key_kek_id TEXT,
  key_nonce  TEXT,
  key_sealed TEXT,
  CHECK ((key_sealed IS NULL) = (key_kek_id IS NULL) AND (key_sealed IS NULL) = (key_nonce IS NULL))
);
INSERT INTO meeting_participant_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- A change to who holds an address takes effect at once in the narrowing
-- direction: the rows naming each member the change concerns (the changed
-- member or account's member, and every member holding the address it now
-- names, which may make it ambiguous) lose that member until the next match,
-- and `rematch_due` asks the next sync of a participant-mode source to match
-- every row again, which grants what is still unique.
-- Lock order everywhere: access_state, then source rows (a writer of
-- participant rows takes its source's row, as offboarding locks a member's
-- sources), then the state row, then participant rows.
CREATE OR REPLACE FUNCTION memrain_participants_unmatch(members TEXT[], addresses TEXT[]) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  affected TEXT[];
  addrs TEXT[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM meeting_participant_sources) THEN RETURN; END IF;
  UPDATE meeting_participant_state SET rematch_due = true WHERE id = 1;
  addrs := ARRAY(SELECT DISTINCT lower(btrim(x)) FROM unnest(addresses) AS x WHERE x IS NOT NULL AND btrim(x) <> '');
  affected := ARRAY(
    SELECT x FROM unnest(members) AS x WHERE x IS NOT NULL
    UNION SELECT m.id FROM members m WHERE lower(btrim(m.email)) = ANY(addrs)
    UNION SELECT a.member_id FROM connector_accounts a
           WHERE a.member_id IS NOT NULL
             AND (lower(btrim(a.account_label)) = ANY(addrs) OR lower(btrim(a.config->>'mailbox_address')) = ANY(addrs)));
  IF cardinality(affected) > 0 THEN
    WITH gone AS (UPDATE meeting_participants SET member_id = NULL WHERE member_id = ANY(affected) RETURNING 1)
    UPDATE meeting_participant_state SET revision = revision + 1 WHERE id = 1 AND EXISTS (SELECT 1 FROM gone);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION memrain_participants_member_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM memrain_participants_unmatch(ARRAY[OLD.id], ARRAY[OLD.email]);
  ELSIF TG_OP = 'INSERT' THEN
    PERFORM memrain_participants_unmatch(ARRAY[NEW.id], ARRAY[NEW.email]);
  ELSE
    PERFORM memrain_participants_unmatch(ARRAY[OLD.id, NEW.id], ARRAY[OLD.email, NEW.email]);
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION memrain_participants_account_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM memrain_participants_unmatch(ARRAY[OLD.member_id], ARRAY[OLD.account_label, OLD.config->>'mailbox_address']);
  ELSIF TG_OP = 'INSERT' THEN
    PERFORM memrain_participants_unmatch(ARRAY[NEW.member_id], ARRAY[NEW.account_label, NEW.config->>'mailbox_address']);
  ELSE
    PERFORM memrain_participants_unmatch(ARRAY[OLD.member_id, NEW.member_id],
      ARRAY[OLD.account_label, OLD.config->>'mailbox_address', NEW.account_label, NEW.config->>'mailbox_address']);
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS memrain_participants_members ON members;
CREATE TRIGGER memrain_participants_members AFTER INSERT OR DELETE ON members
  FOR EACH ROW EXECUTE FUNCTION memrain_participants_member_changed();
DROP TRIGGER IF EXISTS memrain_participants_members_update ON members;
CREATE TRIGGER memrain_participants_members_update AFTER UPDATE OF email, status ON members
  FOR EACH ROW WHEN (OLD.email IS DISTINCT FROM NEW.email OR OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION memrain_participants_member_changed();
DROP TRIGGER IF EXISTS memrain_participants_accounts ON connector_accounts;
CREATE TRIGGER memrain_participants_accounts AFTER INSERT OR DELETE ON connector_accounts
  FOR EACH ROW EXECUTE FUNCTION memrain_participants_account_changed();
DROP TRIGGER IF EXISTS memrain_participants_accounts_update ON connector_accounts;
CREATE TRIGGER memrain_participants_accounts_update AFTER UPDATE OF member_id, status, account_label, config ON connector_accounts
  FOR EACH ROW WHEN (OLD.member_id IS DISTINCT FROM NEW.member_id OR OLD.status IS DISTINCT FROM NEW.status
                     OR OLD.account_label IS DISTINCT FROM NEW.account_label
                     OR OLD.config->>'mailbox_address' IS DISTINCT FROM NEW.config->>'mailbox_address')
  EXECUTE FUNCTION memrain_participants_account_changed();

-- The write guard: a participant-mode source is written only by its
-- connector, the operator and the brain's own writers: a version with no
-- principal (the connector's sync writes none) or the operator's. A caller's
-- credential (an agent, a member's MCP client, a key whose grant names the
-- source) may not overwrite a meeting the people on the call trust, nor write
-- a page under a meeting's name, before or after the connector records its
-- participants, to reach its readers, whatever `written_by` it claims: that
-- label is the caller's own argument.
CREATE OR REPLACE FUNCTION memrain_participant_write_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.written_by_principal IS NULL OR NEW.written_by_principal = 'operator' THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM meeting_participant_sources ps WHERE ps.source_id = NEW.source_id) THEN
    RAISE EXCEPTION 'participant_scoped: % is in a meeting source only the people on each call read; only its connector writes it', NEW.slug
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS memrain_participant_write_guard ON page_versions;
CREATE TRIGGER memrain_participant_write_guard BEFORE INSERT ON page_versions
  FOR EACH ROW EXECUTE FUNCTION memrain_participant_write_guard();

CREATE OR REPLACE FUNCTION memrain_folder_rules_active() RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT btrim(c.value) = '1' FROM config c WHERE c.key = 'access.folder_rules_enabled'), false)
     AND (EXISTS (SELECT 1 FROM access_rules) OR EXISTS (SELECT 1 FROM meeting_participant_sources))
$$;

-- Whether a source is in participant mode and the identity may not read the
-- slug there: not the owner, and no participant row of the slug's meeting
-- names one of its members. Two equality probes on the primary key's prefix.
CREATE OR REPLACE FUNCTION memrain_participant_denied(src TEXT, slug TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT $2 IS NOT NULL
     AND EXISTS (SELECT 1 FROM meeting_participant_sources ps WHERE ps.source_id = COALESCE($1, 'default'))
     AND NOT COALESCE(('member:' || (SELECT btrim(c.value) FROM config c WHERE c.key = 'access.owner_member')) = ANY($3), false)
     AND NOT EXISTS (
       SELECT 1 FROM meeting_participants mp
        WHERE mp.source_id = COALESCE($1, 'default')
          AND mp.page_root IN (lower($2), regexp_replace(lower($2), '/part-[0-9]{3,}$', ''))
          AND mp.member_id IS NOT NULL
          AND ('member:' || mp.member_id) = ANY($3))
$$;

CREATE OR REPLACE FUNCTION memrain_slug_denied(src TEXT, slug TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT ($2 IS NOT NULL AND EXISTS (
    SELECT 1 FROM access_rules r
     WHERE r.source_id = COALESCE($1, 'default')
       AND CASE WHEN right(r.prefix, 1) = '/'
                THEN starts_with(lower($2), r.prefix) OR lower($2) = left(r.prefix, -1)
                ELSE lower($2) = r.prefix END
       AND NOT COALESCE(r.readers && $3, false)))
    OR memrain_participant_denied($1, $2, $3)
$$;

CREATE OR REPLACE FUNCTION memrain_model_page_unvouched(slug TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT $1 IS NOT NULL
     AND EXISTS (SELECT 1 FROM page_versions v WHERE v.slug = $1
                  AND NOT memrain_written_externally(v.written_by, v.written_by_principal)
                  AND v.written_at > COALESCE((SELECT max(o.recorded_at) FROM derived_origin_refs o
                                                WHERE o.row_kind = 'page' AND o.row_id = $1), '-infinity'::timestamptz))
     AND (EXISTS (SELECT 1 FROM pages p JOIN access_rules r
                    ON r.source_id = p.source_id
                    OR r.source_id IN (SELECT d.origin_source_id FROM derived_origins d WHERE d.row_kind = 'page' AND d.row_id = p.slug)
                   WHERE p.slug = $1 AND NOT COALESCE(r.readers && $2, false))
          OR (EXISTS (SELECT 1 FROM pages p JOIN meeting_participant_sources ps
                        ON ps.source_id = p.source_id
                        OR ps.source_id IN (SELECT d.origin_source_id FROM derived_origins d WHERE d.row_kind = 'page' AND d.row_id = p.slug)
                       WHERE p.slug = $1)
              AND NOT COALESCE(('member:' || (SELECT btrim(c.value) FROM config c WHERE c.key = 'access.owner_member')) = ANY($2), false)))
$$;
