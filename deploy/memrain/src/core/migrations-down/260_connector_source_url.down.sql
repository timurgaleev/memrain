-- 260_connector_source_url.down.sql — drops the column and its index, and the
-- place of a fill that was under way, so a later upgrade starts it again from
-- the beginning. The links are read from the providers again then.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 260 THEN
    RAISE EXCEPTION '260 down: migration 260 is not the latest applied migration';
  END IF;
END
$down$;

DELETE FROM connector_cursors WHERE stream = 'source_links';
DROP INDEX IF EXISTS connector_items_no_source_url_idx;
ALTER TABLE connector_items DROP COLUMN IF EXISTS source_url;

DELETE FROM migrations WHERE id = 260;
