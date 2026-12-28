-- 259_loop_extract_dropped.down.sql — drops the column. The counts it held are
-- gone; every page stays read, so nothing is asked of the model again.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 259 THEN
    RAISE EXCEPTION '259 down: migration 259 is not the latest applied migration';
  END IF;
END
$down$;

ALTER TABLE loop_extract_scans DROP COLUMN IF EXISTS dropped;

DELETE FROM migrations WHERE id = 259;
