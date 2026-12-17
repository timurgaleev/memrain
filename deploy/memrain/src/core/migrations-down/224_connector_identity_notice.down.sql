-- 224_connector_identity_notice.down.sql — undo migration 224.
--
--   bun run src/cli.ts apply-migrations --down 224 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 224_connector_identity_notice.down.sql
--
-- Deletes every `identity_changed` notice (the release before cannot show
-- one) and restores the earlier notice kinds. The provider user ids accounts
-- learned stay in their settings. Refuses unless 224 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 224 THEN
    RAISE EXCEPTION '224 down: migration 224 is not the latest applied migration';
  END IF;
END
$down$;

DELETE FROM connector_notices WHERE kind = 'identity_changed';
ALTER TABLE connector_notices DROP CONSTRAINT IF EXISTS connector_notices_kind_check;
ALTER TABLE connector_notices ADD CONSTRAINT connector_notices_kind_check
  CHECK (kind IN ('needs_reconnect', 'mass_delete_held', 'items_held'));

DELETE FROM migrations WHERE id = 224;
