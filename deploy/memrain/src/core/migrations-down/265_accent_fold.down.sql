-- 265_accent_fold.down.sql — words match with their accents only again.
--
-- The chunk keyword vectors and the facts keyword index go back to the text as
-- written. No text or embedding changes. Run it only with the release that
-- shipped 265 stopped: that release calls the functions this drops. Rows stored
-- or rewritten since get their old vector back here, because the release before
-- finds them no other way: with many of them this takes minutes.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 265 THEN
    RAISE EXCEPTION '265 down: migration 265 is not the latest applied migration';
  END IF;
END
$down$;

DROP INDEX IF EXISTS idx_entity_facts_terms;
CREATE INDEX idx_entity_facts_terms ON entity_facts USING gin ((
  to_tsvector('simple'::regconfig, fact || ' ' || replace(COALESCE(entity_slug, ''), '-', ' '))
  || to_tsvector('simple'::regconfig, COALESCE(substring(entity_slug from '/([^/-]+)(?:-[^/]*)?$'), ''))
));

CREATE OR REPLACE FUNCTION chunks_update_search_vector() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  NEW.search_vector :=
    setweight(
      to_tsvector(
        'simple',
        COALESCE(NEW.symbol_name, '') || ' ' ||
        COALESCE(array_to_string(NEW.parent_symbol_path, ' '), '') || ' ' ||
        COALESCE(NEW.doc_comment, '')
      ),
      'A'
    ) ||
    setweight(to_tsvector('simple', COALESCE(NEW.content, '')), 'B');
  RETURN NEW;
END;
$fn$;

UPDATE chunks SET search_vector =
    setweight(to_tsvector('simple', COALESCE(symbol_name, '') || ' ' || COALESCE(array_to_string(parent_symbol_path, ' '), '') || ' ' || COALESCE(doc_comment, '')), 'A')
    || setweight(to_tsvector('simple', COALESCE(content, '')), 'B')
 WHERE concat_ws(' ', symbol_name, array_to_string(parent_symbol_path, ' '), doc_comment, content) ~ '[\u00c0-\u024f\u0300-\u036f\u1e00-\u1eff]'
   AND search_vector = memrain_chunk_search_vector(symbol_name, parent_symbol_path, doc_comment, content);
-- Applied again, the rewrite starts over.
DELETE FROM config WHERE key = 'search.accent_refold';

DROP FUNCTION IF EXISTS memrain_keyword_query(text, boolean);
DROP FUNCTION IF EXISTS memrain_chunk_search_vector(text, text[], text, text);
DROP FUNCTION IF EXISTS memrain_fold_accents(text);

-- The folder rule tests, as 201, 226 and 237 wrote them.

CREATE OR REPLACE FUNCTION memrain_participant_denied(src TEXT, slug TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT $2 IS NOT NULL
     AND EXISTS (SELECT 1 FROM meeting_participant_sources ps WHERE ps.source_id = COALESCE($1, 'default'))
     AND NOT COALESCE(('member:' || (SELECT btrim(c.value) FROM config c WHERE c.key = 'access.owner_member')) = ANY($3), false)
     AND NOT EXISTS (
       SELECT 1 FROM meeting_participants mp
        WHERE mp.source_id = COALESCE($1, 'default')
          AND mp.page_root IN (lower($2), regexp_replace(lower($2), '/part-[0-9]{3,}$', ''))
          AND mp.member_id IS NOT NULL
          AND ('member:' || mp.member_id) = ANY($3))
$$;

CREATE OR REPLACE FUNCTION memrain_slug_denied(src TEXT, slug TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT ($2 IS NOT NULL AND EXISTS (
    SELECT 1 FROM access_rules r
     WHERE r.source_id = COALESCE($1, 'default')
       AND CASE WHEN right(r.prefix, 1) = '/'
                THEN starts_with(lower($2), r.prefix) OR lower($2) = left(r.prefix, -1)
                ELSE lower($2) = r.prefix END
       AND NOT COALESCE(r.readers && $3, false)))
    OR memrain_participant_denied($1, $2, $3)
$$;

CREATE OR REPLACE FUNCTION memrain_doc_slug(src TEXT, path TEXT) RETURNS TEXT
LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN $2 IS NULL THEN NULL
    WHEN $2 ~* '^page(-truth)?://' THEN (
      SELECT COALESCE((SELECT p.slug FROM pages p WHERE p.source_id = COALESCE($1, 'default') AND p.slug = x.cand), lower(x.cand))
        FROM (SELECT CASE WHEN COALESCE($1, 'default') <> 'default' AND starts_with(lower(y.rest), lower($1) || '/')
                          THEN substr(y.rest, length($1) + 2) ELSE y.rest END AS cand
                FROM (SELECT regexp_replace($2, '^page(-truth)?://', '', 'i') AS rest) y) x)
    ELSE (
      SELECT lower(regexp_replace(regexp_replace(
               CASE WHEN s.root IS NOT NULL AND s.root <> '' AND starts_with(lower($2), lower(s.root) || '/') THEN substr($2, length(s.root) + 2) ELSE $2 END,
               '^/+', ''), '\.(md|mdx|markdown)$', '', 'i'))
        FROM (SELECT (SELECT rtrim(so.path_prefix, '/') FROM sources so WHERE so.id = $1) AS root) s)
  END
$$;

CREATE OR REPLACE FUNCTION memrain_ref_pages(ref TEXT) RETURNS SETOF TEXT
LANGUAGE sql STABLE AS $$
  WITH r(x) AS (SELECT regexp_replace($1, '^page(-truth)?://', '', 'i'))
  SELECT p.slug FROM pages p, r WHERE p.slug IN ($1, r.x)
  UNION
  SELECT p.slug FROM pages p, r
   WHERE position('/' in r.x) > 0 AND split_part(r.x, '/', 1) <> 'default'
     AND p.source_id = split_part(r.x, '/', 1) AND p.slug = substr(r.x, length(split_part(r.x, '/', 1)) + 2)
  UNION
  SELECT p.slug FROM documents d JOIN pages p ON p.source_id = d.source_id AND p.slug = memrain_doc_slug(d.source_id, d.source_path)
   WHERE (d.id = $1 OR d.source_path = $1) AND d.source_path ~* '^page(-truth)?://'
$$;

CREATE OR REPLACE FUNCTION memrain_ref_denied(ref TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT $1 IS NOT NULL AND (
    EXISTS (SELECT 1 FROM memrain_ref_pages($1) AS c(slug) JOIN pages p ON p.slug = c.slug
             WHERE memrain_slug_denied(p.source_id, p.slug, $2))
    OR EXISTS (SELECT 1 FROM documents d WHERE (d.id = $1 OR d.source_path = $1)
                AND memrain_slug_denied(d.source_id, memrain_doc_slug(d.source_id, d.source_path), $2)))
$$;

CREATE OR REPLACE FUNCTION memrain_model_page_unvouched(slug TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT $1 IS NOT NULL
     AND EXISTS (SELECT 1 FROM page_versions v WHERE v.slug = $1
                  AND NOT memrain_written_externally(v.written_by, v.written_by_principal)
                  AND v.written_at > COALESCE((SELECT max(o.recorded_at) FROM derived_origin_refs o
                                                WHERE o.row_kind = 'page' AND o.row_id = $1), '-infinity'::timestamptz))
     AND (EXISTS (SELECT 1 FROM pages p JOIN access_rules r
                    ON r.source_id = p.source_id
                    OR r.source_id IN (SELECT d.origin_source_id FROM derived_origins d WHERE d.row_kind = 'page' AND d.row_id = p.slug)
                   WHERE p.slug = $1 AND NOT COALESCE(r.readers && $2, false))
          OR (EXISTS (SELECT 1 FROM pages p JOIN meeting_participant_sources ps
                        ON ps.source_id = p.source_id
                        OR ps.source_id IN (SELECT d.origin_source_id FROM derived_origins d WHERE d.row_kind = 'page' AND d.row_id = p.slug)
                       WHERE p.slug = $1)
              AND NOT COALESCE(('member:' || (SELECT btrim(c.value) FROM config c WHERE c.key = 'access.owner_member')) = ANY($2), false)))
$$;

CREATE OR REPLACE FUNCTION memrain_page_inputs(slug TEXT) RETURNS SETOF TEXT
LANGUAGE sql STABLE AS $$
  SELECT x.slug FROM derived_origin_refs o
    CROSS JOIN LATERAL (
      SELECT memrain_ref_pages(o.ref_id) WHERE o.ref_kind = 'ref'
      UNION SELECT memrain_fact_pages(CASE WHEN o.ref_id ~ '^[0-9]{1,18}$' THEN o.ref_id::bigint END) WHERE o.ref_kind = 'fact'
      UNION SELECT memrain_event_pages(CASE WHEN o.ref_id ~ '^[0-9]{1,18}$' THEN o.ref_id::bigint END) WHERE o.ref_kind = 'timeline'
    ) AS x(slug)
   WHERE o.row_kind = 'page' AND o.row_id = $1
$$;

CREATE OR REPLACE FUNCTION memrain_page_inputs_place_denied(slug TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM derived_origin_refs o
     WHERE o.row_kind = 'page' AND o.row_id = $1
       AND CASE o.ref_kind
             WHEN 'ref' THEN memrain_ref_denied(o.ref_id, $2)
               OR (NOT EXISTS (SELECT 1 FROM memrain_ref_pages(o.ref_id) AS c(slug)
                                JOIN pages rp ON rp.slug = c.slug AND rp.deleted_at IS NULL
                                WHERE rp.source_id IN (SELECT memrain_page_own_sources($1)))
                   AND NOT EXISTS (SELECT 1 FROM documents d
                                    WHERE (d.id = o.ref_id OR d.source_path = o.ref_id) AND d.deleted_at IS NULL
                                      AND COALESCE(d.source_id, 'default') IN (SELECT memrain_page_own_sources($1)))
                   AND memrain_page_rules_denied($1, $2))
             WHEN 'fact' THEN CASE WHEN o.ref_id ~ '^[0-9]{1,18}$' THEN memrain_fact_place_denied(o.ref_id::bigint, $2) ELSE false END
             WHEN 'timeline' THEN CASE WHEN o.ref_id ~ '^[0-9]{1,18}$' THEN memrain_event_place_denied(o.ref_id::bigint, $2) ELSE false END
             ELSE false
           END)
$$;

CREATE OR REPLACE FUNCTION memrain_page_tree_denied(slug TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  WITH RECURSIVE walk(slug, depth, seen) AS (
    SELECT p.slug, 0, ARRAY[p.slug] FROM pages p WHERE p.slug = $1
    UNION ALL
    SELECT n.slug, w.depth + 1, w.seen || n.slug
      FROM walk w CROSS JOIN LATERAL memrain_page_inputs(w.slug) AS n(slug)
     WHERE w.depth < 3 AND n.slug IS NOT NULL AND NOT n.slug = ANY (w.seen))
  SELECT EXISTS (
    SELECT 1 FROM walk w
     WHERE memrain_ref_denied(w.slug, $2)
        OR memrain_model_page_unvouched(w.slug, $2)
        OR memrain_page_inputs_place_denied(w.slug, $2)
        OR (w.depth = 3 AND EXISTS (SELECT 1 FROM memrain_page_inputs(w.slug) AS m(slug)
                                     WHERE m.slug IS NOT NULL AND NOT m.slug = ANY (w.seen))))
$$;

CREATE OR REPLACE FUNCTION memrain_doc_denied(src TEXT, path TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT memrain_slug_denied($1, memrain_doc_slug($1, $2), $3)
      OR ($2 ~* '^page(-truth)?://' AND EXISTS (
            SELECT 1 FROM pages p
             WHERE p.source_id = COALESCE($1, 'default') AND p.slug = memrain_doc_slug($1, $2)
               AND memrain_page_tree_denied(p.slug, $3)))
$$;

DELETE FROM migrations WHERE id = 265;
