-- 251_digest_destinations.down.sql — undo migration 251.
--
--   bun run src/cli.ts apply-migrations --down 251 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 251_digest_destinations.down.sql
--
-- Drops the digest destinations: the digest goes to every confirmed Telegram
-- chat again, as before. Delivery records of Slack, Teams, Google Chat and
-- email digests are deleted (they have no chat); Telegram ones stay, with
-- their chat and message, so buttons on digests already sent keep working.
-- Google Chat notification channels are deleted with their sealed URL and
-- deliveries. Refuses unless 251 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 251 THEN
    RAISE EXCEPTION '251 down: migration 251 is not the latest applied migration';
  END IF;
END
$down$;

DELETE FROM digest_deliveries WHERE chat_id IS NULL;
ALTER TABLE digest_deliveries DROP COLUMN IF EXISTS id;
DROP INDEX IF EXISTS digest_deliveries_destination_idx;
ALTER TABLE digest_deliveries DROP COLUMN IF EXISTS item_refs;
ALTER TABLE digest_deliveries DROP COLUMN IF EXISTS destination_id;
ALTER TABLE digest_deliveries ALTER COLUMN chat_id SET NOT NULL;
DROP INDEX IF EXISTS digest_deliveries_chat_day_idx;
ALTER TABLE digest_deliveries ADD CONSTRAINT digest_deliveries_pkey PRIMARY KEY (recipient, day, chat_id);
DROP TABLE IF EXISTS digest_destinations;

DELETE FROM notification_channels WHERE type = 'google_chat';
ALTER TABLE notification_channels DROP CONSTRAINT IF EXISTS notification_channels_check;
ALTER TABLE notification_channels ADD CONSTRAINT notification_channels_check
  CHECK ((type IN ('slack', 'teams')) = (ciphertext IS NOT NULL));
ALTER TABLE notification_channels DROP CONSTRAINT IF EXISTS notification_channels_type_check;
ALTER TABLE notification_channels ADD CONSTRAINT notification_channels_type_check
  CHECK (type IN ('webhook', 'telegram', 'slack', 'teams'));

DELETE FROM migrations WHERE id = 251;
