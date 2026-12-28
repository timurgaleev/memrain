-- 264_folder_file_attempts.down.sql — drops the count of failed tries. The
-- version before sends a failed image again on every folder sync.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 264 THEN
    RAISE EXCEPTION '264 down: migration 264 is not the latest applied migration';
  END IF;
END
$down$;

ALTER TABLE folder_files DROP COLUMN IF EXISTS attempts;

DELETE FROM migrations WHERE id = 264;
