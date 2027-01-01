-- 293_learned_items_shown.down.sql: undo migration 293.
-- Which items the note listed is forgotten; the items and the owner's answers stay.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 293 THEN
    RAISE EXCEPTION '293 down: migration 293 is not the latest applied migration';
  END IF;
END
$down$;

ALTER TABLE learned_items DROP COLUMN IF EXISTS shown_at;

DELETE FROM migrations WHERE id = 293;
