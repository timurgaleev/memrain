-- 262_secret_marker_key.down.sql — drops the marker key. Markers already in
-- the text keep their keyed fingerprint: the version before reads them as
-- text and leaves them alone, but `reveal` and `restore` there refuse them.
-- The kept originals stay. Upgrading again makes a new key; originals are
-- still found, by the marker recorded for the page.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 262 THEN
    RAISE EXCEPTION '262 down: migration 262 is not the latest applied migration';
  END IF;
END
$down$;

DROP TABLE IF EXISTS secret_marker_key;

DELETE FROM migrations WHERE id = 262;
