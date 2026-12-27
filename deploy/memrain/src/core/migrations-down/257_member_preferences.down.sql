-- 257_member_preferences.down.sql — drops the two lists, their counter and the
-- trigger that clears them. The lists are lost: there is nowhere older to keep
-- them. Mail already marked private stays private.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 257 THEN
    RAISE EXCEPTION '257 down: migration 257 is not the latest applied migration';
  END IF;
END
$down$;

DROP TRIGGER IF EXISTS memrain_member_preferences_clear ON members;
DROP FUNCTION IF EXISTS memrain_member_preferences_clear();
ALTER TABLE members DROP COLUMN IF EXISTS preferences_rev;
ALTER TABLE members DROP COLUMN IF EXISTS private_senders;
ALTER TABLE members DROP COLUMN IF EXISTS own_names;

DELETE FROM migrations WHERE id = 257;
