-- 221_legacy_access_removed.sql — the per-credential source lists are gone.
--
-- Since the switch to collections (218, `memrain collections switch`) nothing
-- reads group_sources, credential_read_shared or source_share_restrictions.
-- This migration copies what they hold into collection_audit and drops them,
-- with source_share_restriction_audit. One way: `memrain collections
-- rollback` is removed with it (the down file is for an upgrade window only).
--
-- 1. A brain that still reads through the lists refuses here, before anything
--    changes: it must prove and apply the switch on the previous release
--    first. Only an empty brain (no page, no member, no live credential, no
--    list row) is switched here, since there is nothing to prove.
-- 2. Every row of the four tables is kept in collection_audit: each
--    restriction audit row as `legacy_share_restriction` with its own time,
--    actor and via; each list row as `legacy_row_dropped` with the row in
--    `before`; one `legacy_removed` row with the counts.
-- 3. The four tables are dropped. Nothing else depends on them (no foreign
--    key, trigger, view or function names them).

DO $guard$
DECLARE
  m TEXT;
  busy TEXT[];
BEGIN
  SELECT model INTO m FROM access_state WHERE id = 1;
  IF m IS NULL THEN
    RAISE EXCEPTION '221: access_state has no row; the brain''s access model is unknown';
  END IF;
  IF m = 'collections' THEN RETURN; END IF;
  busy := ARRAY_REMOVE(ARRAY[
    CASE WHEN EXISTS (SELECT 1 FROM pages) THEN 'pages' END,
    CASE WHEN EXISTS (SELECT 1 FROM members) THEN 'members' END,
    CASE WHEN EXISTS (SELECT 1 FROM access_tokens WHERE revoked_at IS NULL) THEN 'access tokens' END,
    CASE WHEN EXISTS (SELECT 1 FROM oauth_clients WHERE deleted_at IS NULL) THEN 'OAuth clients' END,
    CASE WHEN EXISTS (SELECT 1 FROM oauth_enrollments WHERE revoked_at IS NULL) THEN 'OAuth enrollments' END,
    CASE WHEN EXISTS (SELECT 1 FROM oauth_tokens WHERE revoked_at IS NULL) THEN 'OAuth tokens' END,
    CASE WHEN EXISTS (SELECT 1 FROM group_sources) THEN 'group shares' END,
    CASE WHEN EXISTS (SELECT 1 FROM credential_read_shared) THEN 'read-shared switches' END,
    CASE WHEN EXISTS (SELECT 1 FROM source_share_restrictions) THEN 'share restrictions' END
  ], NULL);
  IF cardinality(busy) > 0 THEN
    RAISE EXCEPTION '221: this brain still reads through the per-credential source lists (it has %). Install the previous release, run `memrain collections plan`, then `memrain collections switch`, and upgrade again.',
      array_to_string(busy, ', ');
  END IF;
  UPDATE access_state SET model = 'collections', switched_at = now(), switched_by = 'migration-221' WHERE id = 1;
  INSERT INTO collection_audit (action, after, actor, via)
  VALUES ('switch', jsonb_build_object('model', 'collections', 'empty_brain', true), 'migration-221', 'migration');
END
$guard$;

-- 2. Keep what the four tables hold.
INSERT INTO collection_audit (action, subject_source, after, actor, via, created_at)
SELECT 'legacy_share_restriction', a.source_id,
       jsonb_build_object('legacy_table', 'source_share_restriction_audit', 'legacy_id', a.id, 'action', a.action),
       a.actor, a.via, a.created_at
  FROM source_share_restriction_audit a ORDER BY a.id;

INSERT INTO collection_audit (action, subject_source, grantee_kind, grantee_id, before, actor, via)
SELECT 'legacy_row_dropped', g.source_id, 'group', g.group_id,
       jsonb_build_object('table', 'group_sources', 'row', to_jsonb(g)), 'migration-221', 'migration'
  FROM group_sources g
UNION ALL
SELECT 'legacy_row_dropped', r.source_id, NULL, NULL,
       jsonb_build_object('table', 'source_share_restrictions', 'row', to_jsonb(r)), 'migration-221', 'migration'
  FROM source_share_restrictions r
UNION ALL
SELECT 'legacy_row_dropped', NULL, c.credential_kind, c.credential_id,
       jsonb_build_object('table', 'credential_read_shared', 'row', to_jsonb(c)), 'migration-221', 'migration'
  FROM credential_read_shared c;

INSERT INTO collection_audit (action, after, actor, via)
SELECT 'legacy_removed', jsonb_build_object(
         'group_sources', (SELECT count(*) FROM group_sources),
         'source_share_restrictions', (SELECT count(*) FROM source_share_restrictions),
         'credential_read_shared', (SELECT count(*) FROM credential_read_shared),
         'source_share_restriction_audit', (SELECT count(*) FROM source_share_restriction_audit)),
       'migration-221', 'migration';

-- 3. Drop them. No CASCADE: anything that still named one would stop this here.
DROP TABLE source_share_restriction_audit;
DROP TABLE source_share_restrictions;
DROP TABLE credential_read_shared;
DROP TABLE group_sources;
