-- Nothing is lost: every sketch is computed from its embedding.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 255 THEN
    RAISE EXCEPTION '255 down: migration 255 is not the latest applied migration';
  END IF;
END
$down$;

DROP TRIGGER IF EXISTS embedding_sketch ON embeddings;
DROP FUNCTION IF EXISTS memrain_embedding_sketch();
DROP TABLE IF EXISTS embedding_sketches;

DELETE FROM migrations WHERE id = 255;
