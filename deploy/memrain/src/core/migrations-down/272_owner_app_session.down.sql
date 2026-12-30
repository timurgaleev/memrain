-- 272_owner_app_session.down.sql — undo migration 272.
--
--   bun run src/cli.ts apply-migrations --down 272 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 272_owner_app_session.down.sql
--
-- Ends the /app sessions the owner opened with a passkey of the admin panel
-- (the release before it does not know them) and drops the wait column.
-- Refuses unless 272 is the latest migration.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 272 THEN
    RAISE EXCEPTION '272 down: migration 272 is not the latest applied migration';
  END IF;
END
$down$;

DELETE FROM member_web_sessions WHERE via = 'admin_passkey';
ALTER TABLE member_web_sessions DROP CONSTRAINT IF EXISTS member_web_sessions_via_check;
ALTER TABLE member_web_sessions ADD CONSTRAINT member_web_sessions_via_check CHECK (via IN ('passkey', 'invite', 'oidc'));
ALTER TABLE member_web_sessions DROP COLUMN IF EXISTS wait_until;

DELETE FROM migrations WHERE id = 272;
