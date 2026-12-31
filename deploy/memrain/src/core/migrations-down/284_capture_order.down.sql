-- 284_capture_order.down.sql: undo migration 284. The order of the captures on
-- a page is no longer kept with its versions; no text, version or job changes.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 284 THEN
    RAISE EXCEPTION '284 down: migration 284 is not the latest applied migration';
  END IF;
END
$down$;

ALTER TABLE page_versions DROP COLUMN IF EXISTS capture_wrote;
ALTER TABLE page_versions DROP COLUMN IF EXISTS capture_id;
ALTER TABLE page_versions DROP COLUMN IF EXISTS capture_accepted_at;

DELETE FROM migrations WHERE id = 284;
