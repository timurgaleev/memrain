-- 208_member_connectors.down.sql — undo migration 208.
--
--   bun run src/cli.ts apply-migrations --down 208 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 208_member_connectors.down.sql
--
-- Restores memrain_brain_serves_several as migration 181 defined it, and
-- drops member_sources, connector_accounts.member_id, the member session
-- columns of connector_oauth_states and connector_audit (the admin's caps and
-- member-connect history goes with it); pending member connect states are
-- deleted. Roll the code back first. It refuses, and changes nothing, while a
-- member holds a connector source or an account names a member: without
-- member_sources those sources would no longer be private to their member.
-- Disconnect the accounts and remove the sources first. It also refuses
-- unless 208 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 208 THEN
    RAISE EXCEPTION '208 down: migration 208 is not the latest applied migration';
  END IF;
  IF EXISTS (SELECT 1 FROM member_sources) THEN
    RAISE EXCEPTION '208 down: a member holds a connector source; remove it before rolling back';
  END IF;
  IF EXISTS (SELECT 1 FROM connector_accounts WHERE member_id IS NOT NULL) THEN
    RAISE EXCEPTION '208 down: a connector account names a member; disconnect it before rolling back';
  END IF;
END
$down$;

DELETE FROM connector_oauth_states WHERE admin_session_hash IS NULL;
ALTER TABLE connector_oauth_states DROP CONSTRAINT IF EXISTS connector_oauth_states_one_session;
ALTER TABLE connector_oauth_states DROP COLUMN IF EXISTS member_session_hash;
ALTER TABLE connector_oauth_states DROP COLUMN IF EXISTS member_id;
ALTER TABLE connector_oauth_states ALTER COLUMN admin_session_hash SET NOT NULL;

DROP INDEX IF EXISTS idx_connector_accounts_member;
ALTER TABLE connector_accounts DROP COLUMN IF EXISTS member_id;

-- Migration 181's body again, before the table it would read goes.
CREATE OR REPLACE FUNCTION memrain_brain_serves_several() RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT (SELECT count(*) >= 2 FROM members WHERE status = 'enabled')
      OR COALESCE(lower(btrim((SELECT value FROM config WHERE key = 'access.serves'))) = 'several', false)
$$;

DROP TABLE IF EXISTS member_sources;
DROP TABLE IF EXISTS connector_audit;

DELETE FROM migrations WHERE id = 208;
