-- 288_page_kinds.down.sql: undo migration 288.
-- Refuses while the table holds a kind: what people wrote there would be lost. Pages keep the kind they have either way:
-- it is a word in pages.type, and a page can be given another one with `memrain page-retype`.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 288 THEN
    RAISE EXCEPTION '288 down: migration 288 is not the latest applied migration';
  END IF;
  IF EXISTS (SELECT 1 FROM page_kinds) THEN
    RAISE EXCEPTION '288 down: kinds of pages were added or renamed and would be lost; write them down (SELECT * FROM page_kinds), empty the table (DELETE FROM page_kinds), then run this again';
  END IF;
END
$down$;

DROP TABLE IF EXISTS page_kinds;

DELETE FROM migrations WHERE id = 288;
