-- Nothing is lost: the function gets the body of migration 184 back, which
-- returns the same rank and reads every page of the source to find it.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 256 THEN
    RAISE EXCEPTION '256 down: migration 256 is not the latest applied migration';
  END IF;
END
$down$;

CREATE OR REPLACE FUNCTION memrain_document_trust_rank(doc_id TEXT)
RETURNS INT
LANGUAGE sql STABLE
SET search_path = pg_catalog, public AS $fn$
  SELECT LEAST(
    COALESCE(memrain_trust_rank(d.trust_tier), 3),
    memrain_trust_rank(memrain_write_trust_tier(NULL, d.source_id)),
    COALESCE((SELECT MIN(memrain_page_trust_rank(p.slug, p.source_id)) FROM pages p
               WHERE p.source_id = COALESCE(d.source_id, 'default')
                 AND d.source_path IN (
                   CASE WHEN p.source_id = 'default' THEN 'page://' || p.slug ELSE 'page://' || p.source_id || '/' || p.slug END,
                   CASE WHEN p.source_id = 'default' THEN 'page-truth://' || p.slug ELSE 'page-truth://' || p.source_id || '/' || p.slug END,
                   p.slug, p.slug || '.md', p.slug || '.markdown')), 3))
    FROM documents d WHERE d.id = doc_id
$fn$;

DELETE FROM migrations WHERE id = 256;
