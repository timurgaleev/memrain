-- 200_credential_read_shared.down.sql — undo migration 200.
--
--   bun run src/cli.ts apply-migrations --down 200 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 200_credential_read_shared.down.sql
--
-- Drops the read-shared switches and the share restrictions with their
-- history. Roll the code back first: every switched credential then reads
-- only its own grant again. A later forward run starts with every switch off
-- and restricts only the sources groups share at that time (a source that was
-- unshared meanwhile is no longer restricted); the audit rows in
-- oauth_grant_audit stay. It refuses, and changes nothing, unless 200 is the
-- latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 200 THEN
    RAISE EXCEPTION '200 down: migration 200 is not the latest applied migration';
  END IF;
END
$down$;

DROP TABLE IF EXISTS source_share_restriction_audit;
DROP TABLE IF EXISTS source_share_restrictions;
DROP TABLE IF EXISTS credential_read_shared;

DELETE FROM migrations WHERE id = 200;
