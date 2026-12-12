-- 221_legacy_access_removed.down.sql — undo migration 221.
--
--   bun run src/cli.ts apply-migrations --down 221 --yes   (every app process stopped)
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 221_legacy_access_removed.down.sql
--
-- For an upgrade window only: the code before 221 still selects from these
-- tables, so run this before deploying it. The four tables come back with
-- their 163/200 definitions and the rows 221 kept in collection_audit
-- (restriction audit rows with their own ids, times, actors and vias). A list
-- row whose group or source was deleted since cannot come back and is skipped
-- (a NOTICE counts them). The audit rows 221 wrote are deleted, and an empty
-- brain 221 switched goes back to the legacy model. It refuses, and changes
-- nothing, unless 221 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 221 THEN
    RAISE EXCEPTION '221 down: migration 221 is not the latest applied migration';
  END IF;
  -- A brain 221 switched goes back to legacy only while it holds nothing that decides access (members, live
  -- credentials, collections): written under collections rules, the legacy rules would read them and could open access.
  IF EXISTS (SELECT 1 FROM collection_audit WHERE action = 'switch' AND actor = 'migration-221'
               AND after ->> 'empty_brain' = 'true') AND (
       EXISTS (SELECT 1 FROM members)
    OR EXISTS (SELECT 1 FROM access_tokens WHERE revoked_at IS NULL)
    OR EXISTS (SELECT 1 FROM oauth_clients WHERE deleted_at IS NULL)
    OR EXISTS (SELECT 1 FROM oauth_enrollments WHERE revoked_at IS NULL)
    OR EXISTS (SELECT 1 FROM oauth_tokens WHERE revoked_at IS NULL)
    OR EXISTS (SELECT 1 FROM collections) OR EXISTS (SELECT 1 FROM collection_grants)
    OR EXISTS (SELECT 1 FROM credential_scopes)) THEN
    RAISE EXCEPTION '221 down: this brain was switched to collections by 221 and now holds members, credentials or collections; it stays on collections (restore the pre-upgrade dump instead)';
  END IF;
END
$down$;

CREATE TABLE group_sources (
  group_id   TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  source_id  TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, source_id)
);

CREATE TABLE credential_read_shared (
  credential_kind TEXT NOT NULL CHECK (credential_kind IN ('token', 'client')),
  credential_id   TEXT NOT NULL CHECK (length(credential_id) BETWEEN 1 AND 200),
  actor           TEXT NOT NULL,
  via             TEXT NOT NULL CHECK (via IN ('cli', 'admin_api')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (credential_kind, credential_id)
);

CREATE TABLE source_share_restrictions (
  source_id   TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
  actor       TEXT NOT NULL,
  via         TEXT NOT NULL CHECK (via IN ('cli', 'admin_api', 'app', 'migration')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE source_share_restriction_audit (
  id          BIGSERIAL PRIMARY KEY,
  source_id   TEXT NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('restrict', 'unrestrict')),
  actor       TEXT NOT NULL,
  via         TEXT NOT NULL CHECK (via IN ('cli', 'admin_api', 'app', 'migration')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $rows$
DECLARE
  kept INTEGER;
  restored INTEGER := 0;
  n INTEGER;
BEGIN
  SELECT count(*) INTO kept FROM collection_audit WHERE action = 'legacy_row_dropped' AND actor = 'migration-221';

  INSERT INTO group_sources
  SELECT (jsonb_populate_record(NULL::group_sources, a.before -> 'row')).*
    FROM collection_audit a
   WHERE a.action = 'legacy_row_dropped' AND a.actor = 'migration-221' AND a.before ->> 'table' = 'group_sources'
     -- A group or source deleted and created again under the same id since is a different one: it inherits nothing.
     AND EXISTS (SELECT 1 FROM groups g WHERE g.id = a.before -> 'row' ->> 'group_id'
                  AND g.created_at <= (a.before -> 'row' ->> 'created_at')::timestamptz)
     AND EXISTS (SELECT 1 FROM sources s WHERE s.id = a.before -> 'row' ->> 'source_id'
                  AND s.created_at <= (a.before -> 'row' ->> 'created_at')::timestamptz);
  GET DIAGNOSTICS n = ROW_COUNT; restored := restored + n;

  INSERT INTO source_share_restrictions
  SELECT (jsonb_populate_record(NULL::source_share_restrictions, a.before -> 'row')).*
    FROM collection_audit a
   WHERE a.action = 'legacy_row_dropped' AND a.actor = 'migration-221' AND a.before ->> 'table' = 'source_share_restrictions'
     AND EXISTS (SELECT 1 FROM sources s WHERE s.id = a.before -> 'row' ->> 'source_id'
                  AND s.created_at <= (a.before -> 'row' ->> 'created_at')::timestamptz);
  GET DIAGNOSTICS n = ROW_COUNT; restored := restored + n;

  INSERT INTO credential_read_shared
  SELECT (jsonb_populate_record(NULL::credential_read_shared, a.before -> 'row')).*
    FROM collection_audit a
   WHERE a.action = 'legacy_row_dropped' AND a.actor = 'migration-221' AND a.before ->> 'table' = 'credential_read_shared';
  GET DIAGNOSTICS n = ROW_COUNT; restored := restored + n;

  IF restored < kept THEN
    RAISE NOTICE '221 down: % list row(s) name a group or source deleted since and were not restored', kept - restored;
  END IF;
END
$rows$;

INSERT INTO source_share_restriction_audit (id, source_id, action, actor, via, created_at)
SELECT (a.after ->> 'legacy_id')::bigint, a.subject_source, a.after ->> 'action', a.actor, a.via, a.created_at
  FROM collection_audit a
 WHERE a.action = 'legacy_share_restriction' AND a.after ->> 'legacy_table' = 'source_share_restriction_audit'
 ORDER BY 1;
SELECT setval(pg_get_serial_sequence('source_share_restriction_audit', 'id'),
              GREATEST((SELECT max(id) FROM source_share_restriction_audit), 1),
              (SELECT max(id) FROM source_share_restriction_audit) IS NOT NULL);

UPDATE access_state SET model = 'legacy', switched_at = NULL, switched_by = NULL WHERE id = 1 AND switched_by = 'migration-221';
DELETE FROM collection_audit
 WHERE action IN ('legacy_share_restriction', 'legacy_row_dropped', 'legacy_removed')
    OR (action = 'switch' AND actor = 'migration-221');

DELETE FROM migrations WHERE id = 221;
