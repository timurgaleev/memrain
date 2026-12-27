-- 256_document_trust_rank_lookup.sql — find the page behind a document by key.
--
-- memrain_document_trust_rank (184) matched the page a document mirrors only
-- by a path built from the page row, which no index serves: every call read
-- every page of the source. The insert triggers of facts, timeline events,
-- atoms and takes call it, and a concept page calls it once per atom, so on a
-- brain with 28,000 pages one concept took about 30 seconds.
--
-- The slug now comes from the document's own path as well (core/model-read-opt-out.ts
-- documentPageSlugsSql). The match on the built path stays and decides, so the
-- function returns what it returned before.
--
-- Changes: one function body. No row changes.

CREATE OR REPLACE FUNCTION memrain_document_trust_rank(doc_id TEXT)
RETURNS INT
LANGUAGE sql STABLE
SET search_path = pg_catalog, public AS $fn$
  SELECT LEAST(
    COALESCE(memrain_trust_rank(d.trust_tier), 3),
    memrain_trust_rank(memrain_write_trust_tier(NULL, d.source_id)),
    COALESCE((SELECT MIN(memrain_page_trust_rank(p.slug, p.source_id)) FROM pages p
               WHERE p.source_id = COALESCE(d.source_id, 'default')
                 AND p.slug IN (
                   CASE WHEN COALESCE(d.source_id, 'default') <> 'default' AND left(m.path, length(d.source_id) + 1) = d.source_id || '/'
                        THEN substring(m.path FROM length(d.source_id) + 2) ELSE m.path END,
                   d.source_path, left(d.source_path, -3), left(d.source_path, -9))
                 AND d.source_path IN (
                   CASE WHEN p.source_id = 'default' THEN 'page://' || p.slug ELSE 'page://' || p.source_id || '/' || p.slug END,
                   CASE WHEN p.source_id = 'default' THEN 'page-truth://' || p.slug ELSE 'page-truth://' || p.source_id || '/' || p.slug END,
                   p.slug, p.slug || '.md', p.slug || '.markdown')), 3))
    FROM documents d
   CROSS JOIN LATERAL (SELECT regexp_replace(d.source_path, '^page(-truth)?://', '') AS path) m
   WHERE d.id = doc_id
$fn$;
