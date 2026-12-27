-- 255_embedding_sketches.sql — a one-bit copy of every chunk embedding, for fast search.
--
-- A search multiplies each similarity by a folder weight, an order no vector
-- index serves, so it read every embedding (about 2 KB a chunk): seconds on a
-- large brain with a small cache. The HNSW index is no substitute: on a brain
-- with one large source it can miss a small source entirely.
--
-- embedding_sketches: one row per embedding, `bits` holding one bit per
-- dimension (pgvector's binary_quantize), 32 times smaller than the numbers.
-- Search scores every sketch, then ranks the best candidates on the full
-- embedding (core/search/vector.ts). document_id is the chunk's document, so
-- that pass never reads the chunk texts. A chunk never moves to another
-- document. A trigger keeps the row in step with its embedding, and deleting
-- the embedding deletes it.
--
-- pgvector before 0.7 has no binary_quantize: the table stays empty and search
-- keeps reading every embedding.
--
-- Changes: one new table, filled from the embeddings here (about a minute for
-- 200,000 on a small instance), and one trigger. No existing row changes.

CREATE TABLE IF NOT EXISTS embedding_sketches (
  chunk_id TEXT PRIMARY KEY REFERENCES embeddings(chunk_id) ON DELETE CASCADE,
  document_id TEXT NOT NULL,
  bits BIT VARYING NOT NULL
);

CREATE OR REPLACE FUNCTION memrain_embedding_sketch() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $fn$
BEGIN
  INSERT INTO embedding_sketches (chunk_id, document_id, bits)
  SELECT c.id, c.document_id, binary_quantize(NEW.vector) FROM chunks c WHERE c.id = NEW.chunk_id
  ON CONFLICT (chunk_id) DO UPDATE SET document_id = EXCLUDED.document_id, bits = EXCLUDED.bits;
  RETURN NULL;
END
$fn$;

DO $mig$
BEGIN
  IF to_regtype('halfvec') IS NULL THEN
    RAISE NOTICE '255: pgvector has no binary_quantize; embedding_sketches stays empty';
    RETURN;
  END IF;
  DROP TRIGGER IF EXISTS embedding_sketch ON embeddings;
  CREATE TRIGGER embedding_sketch AFTER INSERT OR UPDATE OF vector ON embeddings
    FOR EACH ROW EXECUTE FUNCTION memrain_embedding_sketch();
  INSERT INTO embedding_sketches (chunk_id, document_id, bits)
  SELECT e.chunk_id, c.document_id, binary_quantize(e.vector)
    FROM embeddings e JOIN chunks c ON c.id = e.chunk_id
  ON CONFLICT (chunk_id) DO NOTHING;
END
$mig$;

ANALYZE embedding_sketches;
