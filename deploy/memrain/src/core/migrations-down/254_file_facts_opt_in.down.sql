-- The switches 254 turned off stay off: which accounts had one is not kept, and
-- before 254 a file account's switch read nothing either way.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 254 THEN
    RAISE EXCEPTION '254 down: migration 254 is not the latest applied migration';
  END IF;
END
$down$;

DELETE FROM migrations WHERE id = 254;
