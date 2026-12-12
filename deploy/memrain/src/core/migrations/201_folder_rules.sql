-- 201_folder_rules.sql — per-folder read rules inside a source.
--
-- A rule names one source and either a folder (a slug prefix ending in '/')
-- or one exact slug, and the readers allowed under it: members
-- (`member:<id>`) and groups (`group:<id>`). A slug a rule covers is denied
-- to every caller none of its readers names; a slug several rules cover must
-- pass each of them. Rules are checked at read time by the functions below
-- (core/folder-rules.ts); no page is restamped and no existing row changes.
--
-- A narrowing change (a new rule, readers taken away) is applied at once. A
-- widening one (a rule removed, readers added) waits in access_rule_pending
-- until `memrain access apply --yes --expect <hash>`. Every applied change
-- is a revision; access_rule_audit records every request, held or applied.
-- Rules are enforced only while config access.folder_rules_enabled = 1:
-- memrain_folder_rules_active() is false otherwise, and with no rule at all.
--
-- derived_origin_refs records the pages, documents, facts and timeline rows a
-- model-written page or take was built from, so such a row follows the rules
-- of what it came from.
--
-- New tables and functions only: no existing table, column, function or
-- trigger changes.

CREATE TABLE IF NOT EXISTS access_rules (
  source_id  TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  prefix     TEXT NOT NULL CHECK (length(prefix) <= 512 AND prefix ~ '^([a-z0-9][a-z0-9._-]*/)*[a-z0-9][a-z0-9._-]*/?$'
                                  AND position('..' in prefix) = 0),
  rule_id    TEXT NOT NULL CHECK (rule_id ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  readers    TEXT[] NOT NULL CHECK (cardinality(readers) <= 256
                                    AND array_to_string(readers, ',') ~ '^(((member|group):[a-z0-9][a-z0-9-]{1,62})(,(member|group):[a-z0-9][a-z0-9-]{1,62})*)?$'),
  revision   BIGINT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, prefix),
  UNIQUE (source_id, rule_id)
);

-- A widening change waiting for `memrain access apply`: new readers, or NULL
-- readers for a rule to remove.
CREATE TABLE IF NOT EXISTS access_rule_pending (
  source_id    TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  prefix       TEXT NOT NULL CHECK (length(prefix) <= 512 AND prefix ~ '^([a-z0-9][a-z0-9._-]*/)*[a-z0-9][a-z0-9._-]*/?$'
                                    AND position('..' in prefix) = 0),
  rule_id      TEXT NOT NULL CHECK (rule_id ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  readers      TEXT[] CHECK (readers IS NULL OR (cardinality(readers) BETWEEN 1 AND 256
                             AND array_to_string(readers, ',') ~ '^((member|group):[a-z0-9][a-z0-9-]{1,62})(,(member|group):[a-z0-9][a-z0-9-]{1,62})*$')),
  requested_by TEXT NOT NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, prefix)
);

-- One row per applied change; `rules` is the whole applied rulebook after it.
-- No foreign key: the history outlives a deleted source.
CREATE TABLE IF NOT EXISTS access_rule_revisions (
  revision    BIGSERIAL PRIMARY KEY,
  change_kind TEXT NOT NULL CHECK (change_kind IN ('narrowing', 'widening', 'mixed', 'flag_on', 'flag_off')),
  changes     JSONB NOT NULL,
  rules       JSONB NOT NULL,
  plan_hash   TEXT,
  actor       TEXT NOT NULL,
  via         TEXT NOT NULL CHECK (via IN ('cli', 'admin_api', 'template')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS access_rule_audit (
  id         BIGSERIAL PRIMARY KEY,
  action     TEXT NOT NULL CHECK (action IN ('add', 'remove', 'apply', 'flag', 'template', 'vouch')),
  outcome    TEXT NOT NULL CHECK (outcome IN ('applied', 'held', 'unchanged', 'refused')),
  source_id  TEXT,
  prefix     TEXT,
  detail     JSONB NOT NULL DEFAULT '{}'::jsonb,
  revision   BIGINT,
  actor      TEXT NOT NULL,
  via        TEXT NOT NULL CHECK (via IN ('cli', 'admin_api', 'template')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS derived_origin_refs (
  row_kind    TEXT NOT NULL CHECK (row_kind IN ('page', 'take')),
  row_id      TEXT NOT NULL,
  ref_kind    TEXT NOT NULL CHECK (ref_kind IN ('ref', 'fact', 'timeline', 'none')),
  ref_id      TEXT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (row_kind, row_id, ref_kind, ref_id)
);

-- Rules are enforced: the flag is on and at least one rule exists. Read once
-- per statement as an InitPlan.
CREATE OR REPLACE FUNCTION memrain_folder_rules_active() RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT btrim(c.value) = '1' FROM config c WHERE c.key = 'access.folder_rules_enabled'), false)
     AND EXISTS (SELECT 1 FROM access_rules)
$$;

-- The latest applied revision (0 before the first); part of the query cache key.
CREATE OR REPLACE FUNCTION memrain_folder_rules_revision() RETURNS BIGINT
LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT max(r.revision) FROM access_rule_revisions r), 0)::bigint
$$;

-- A slug in a source that a rule covers and the identity (member:/group:
-- entries) passes none of the readers of. A folder rule covers the slugs
-- under it and the folder's own page (`a/b/` covers `a/b`), a page rule only
-- its own slug; slugs compare lower-cased.
-- Positional parameters, so no column a later change brings into scope can
-- shadow them.
CREATE OR REPLACE FUNCTION memrain_slug_denied(src TEXT, slug TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT $2 IS NOT NULL AND EXISTS (
    SELECT 1 FROM access_rules r
     WHERE r.source_id = COALESCE($1, 'default')
       AND CASE WHEN right(r.prefix, 1) = '/'
                THEN starts_with(lower($2), r.prefix) OR lower($2) = left(r.prefix, -1)
                ELSE lower($2) = r.prefix END
       AND NOT COALESCE(r.readers && $3, false))
$$;

-- The slug a document stands for: the page a `page://` or `page-truth://`
-- mirror names (core/page-index.ts writes `page://<slug>` in the default
-- source, `page://<source>/<slug>` elsewhere), else the path read as a slug:
-- under its source's root, without a markdown extension, lower-cased.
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

-- Every page a ref may name, whatever its spelling: a slug, `source/slug`, a
-- `page://` or `page-truth://` path, or the id or path of the document that
-- mirrors the page. A spelling two pages could answer to names both, so a
-- test over the result fails closed. Each lookup is by slug.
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

-- A ref (any spelling memrain_ref_pages reads, or a document's id or path)
-- under a rule the identity does not pass.
CREATE OR REPLACE FUNCTION memrain_ref_denied(ref TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT $1 IS NOT NULL AND (
    EXISTS (SELECT 1 FROM memrain_ref_pages($1) AS c(slug) JOIN pages p ON p.slug = c.slug
             WHERE memrain_slug_denied(p.source_id, p.slug, $2))
    OR EXISTS (SELECT 1 FROM documents d WHERE (d.id = $1 OR d.source_path = $1)
                AND memrain_slug_denied(d.source_id, memrain_doc_slug(d.source_id, d.source_path), $2)))
$$;

-- A page version written from outside the brain: through a caller's
-- credential (not a chat answer or a take edit, which restate what the brain
-- holds), or by an importer or connector that copies outside content in.
-- Every other version (the operator's own writes and every model writer,
-- known or not) may restate what it read.
CREATE OR REPLACE FUNCTION memrain_written_externally(written_by TEXT, principal TEXT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE AS $$
  SELECT ($2 IS NOT NULL AND $2 <> 'operator'
          AND COALESCE($1, '') NOT IN ('app-chat', 'admin-chat') AND COALESCE($1, '') NOT LIKE 'takes\_%')
      OR COALESCE($1, '') IN ('import', 'import-calls', 'capture-cli', 'transcripts-ingest', 'app-onboarding')
      OR COALESCE($1, '') LIKE 'connector-%'
      OR COALESCE($1, '') LIKE 'webhook:%'
$$;

-- A page with a version not written from outside (memrain_written_externally)
-- that is newer than the last record of its inputs (none at all included):
-- what that version was built from is unknown, so the page is denied to a
-- caller that fails any rule of its source or of a source it was derived
-- from. A writer that records its inputs after writing (think, concepts,
-- saved answers, enrichment) renews the record; `memrain access vouch <slug>`
-- records that it read nothing.
CREATE OR REPLACE FUNCTION memrain_model_page_unvouched(slug TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT $1 IS NOT NULL
     AND EXISTS (SELECT 1 FROM page_versions v WHERE v.slug = $1
                  AND NOT memrain_written_externally(v.written_by, v.written_by_principal)
                  AND v.written_at > COALESCE((SELECT max(o.recorded_at) FROM derived_origin_refs o
                                                WHERE o.row_kind = 'page' AND o.row_id = $1), '-infinity'::timestamptz))
     AND EXISTS (SELECT 1 FROM pages p JOIN access_rules r
                   ON r.source_id = p.source_id
                   OR r.source_id IN (SELECT d.origin_source_id FROM derived_origins d WHERE d.row_kind = 'page' AND d.row_id = p.slug)
                  WHERE p.slug = $1 AND NOT COALESCE(r.readers && $2, false))
$$;

-- Place-only tests: a row by where it and the rows it names live, never by
-- what a model built them from. The lineage tests below build on these and
-- never call each other, so no function recurses.

-- A chunk key (a timeline or fact's source_chunk_id) under a rule by place: a
-- meeting or body projection names its page, anything else may be a chunk id.
-- Mirrors memrain_chunk_source.
CREATE OR REPLACE FUNCTION memrain_chunk_place_denied(chunk_id TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN $1 IS NULL THEN false
    WHEN $1 LIKE 'meeting-timeline:%' THEN memrain_ref_denied(substr($1, length('meeting-timeline:') + 1), $2)
    WHEN $1 LIKE 'body-timeline:%' THEN memrain_ref_denied(split_part(substr($1, length('body-timeline:') + 1), ':', 1), $2)
    ELSE EXISTS (SELECT 1 FROM chunks c JOIN documents d ON d.id = c.document_id
                  WHERE c.id = $1 AND memrain_slug_denied(d.source_id, memrain_doc_slug(d.source_id, d.source_path), $2))
  END
$$;

-- The pages a chunk key was read from: the page a projection names, or the
-- page whose mirror document holds the chunk.
CREATE OR REPLACE FUNCTION memrain_chunk_pages(chunk_id TEXT) RETURNS SETOF TEXT
LANGUAGE sql STABLE AS $$
  SELECT c.slug FROM memrain_ref_pages(CASE
      WHEN $1 LIKE 'meeting-timeline:%' THEN substr($1, length('meeting-timeline:') + 1)
      WHEN $1 LIKE 'body-timeline:%' THEN split_part(substr($1, length('body-timeline:') + 1), ':', 1)
    END) AS c(slug)
  UNION
  SELECT p.slug FROM chunks ch JOIN documents d ON d.id = ch.document_id
    JOIN pages p ON p.source_id = d.source_id AND p.slug = memrain_doc_slug(d.source_id, d.source_path)
   WHERE ch.id = $1 AND d.source_path ~* '^page(-truth)?://'
$$;

-- A fact by place: its entity, the pages and chunk it was taken from, and the
-- members a consolidated fact restates.
CREATE OR REPLACE FUNCTION memrain_fact_place_denied(id BIGINT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM entity_facts f WHERE (f.id = $1 OR f.consolidated_into = $1)
       AND (memrain_slug_denied(f.source_id, f.entity_slug, $2) OR memrain_ref_denied(f.entity_slug, $2)
            OR memrain_ref_denied(f.source_slug, $2) OR memrain_ref_denied(f.source_markdown_slug, $2)
            OR memrain_chunk_place_denied(f.source_chunk_id, $2)))
$$;

-- The pages a fact (and the members it restates) was taken from.
CREATE OR REPLACE FUNCTION memrain_fact_pages(id BIGINT) RETURNS SETOF TEXT
LANGUAGE sql STABLE AS $$
  SELECT x.slug FROM entity_facts f
    CROSS JOIN LATERAL (SELECT memrain_ref_pages(f.source_slug) UNION SELECT memrain_ref_pages(f.source_markdown_slug)
                        UNION SELECT memrain_chunk_pages(f.source_chunk_id)) AS x(slug)
   WHERE f.id = $1 OR f.consolidated_into = $1
$$;

-- A timeline row by place: its page, its event page and the chunk it was taken from.
CREATE OR REPLACE FUNCTION memrain_event_place_denied(id BIGINT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM timeline_events e WHERE e.id = $1
       AND (memrain_slug_denied(e.source_id, e.slug, $2) OR memrain_ref_denied(e.slug, $2)
            OR memrain_ref_denied(e.event_slug, $2) OR memrain_chunk_place_denied(e.source_chunk_id, $2)))
$$;

-- The pages a timeline row was taken from: its event page and its chunk's page.
CREATE OR REPLACE FUNCTION memrain_event_pages(id BIGINT) RETURNS SETOF TEXT
LANGUAGE sql STABLE AS $$
  SELECT x.slug FROM timeline_events e
    CROSS JOIN LATERAL (SELECT memrain_ref_pages(e.event_slug) UNION SELECT memrain_chunk_pages(e.source_chunk_id)) AS x(slug)
   WHERE e.id = $1
$$;

-- The pages a page's recorded inputs name, directly or through the facts and
-- timeline rows it read. The id casts sit behind CASE.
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

-- One page's own record by place: an input ref, fact or timeline row it read
-- under a rule the identity does not pass.
CREATE OR REPLACE FUNCTION memrain_page_inputs_place_denied(slug TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM derived_origin_refs o
     WHERE o.row_kind = 'page' AND o.row_id = $1
       AND CASE o.ref_kind
             WHEN 'ref' THEN memrain_ref_denied(o.ref_id, $2)
             WHEN 'fact' THEN CASE WHEN o.ref_id ~ '^[0-9]{1,18}$' THEN memrain_fact_place_denied(o.ref_id::bigint, $2) ELSE false END
             WHEN 'timeline' THEN CASE WHEN o.ref_id ~ '^[0-9]{1,18}$' THEN memrain_event_place_denied(o.ref_id::bigint, $2) ELSE false END
             ELSE false
           END)
$$;

-- The full page test: the page and every page it was built from, up to three
-- steps away (directly, or through the facts and timeline rows it read), each
-- by its place, by its own recorded inputs and by memrain_model_page_unvouched.
-- A page whose inputs go deeper than that is denied (fail closed); a page seen
-- twice on one path is not walked again.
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

-- A ref whose pages fail the full page test.
CREATE OR REPLACE FUNCTION memrain_ref_tree_denied(ref TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT $1 IS NOT NULL AND EXISTS (SELECT 1 FROM memrain_ref_pages($1) AS c(slug) WHERE memrain_page_tree_denied(c.slug, $2))
$$;

-- A chunk key under a rule: by place, or a page it was read from fails the full page test.
CREATE OR REPLACE FUNCTION memrain_chunk_denied(chunk_id TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT memrain_chunk_place_denied($1, $2)
      OR EXISTS (SELECT 1 FROM memrain_chunk_pages($1) AS c(slug) WHERE memrain_page_tree_denied(c.slug, $2))
$$;

-- A fact under a rule: by place, or a page it was taken from fails the full page test.
CREATE OR REPLACE FUNCTION memrain_fact_folder_denied(id BIGINT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT memrain_fact_place_denied($1, $2)
      OR EXISTS (SELECT 1 FROM memrain_fact_pages($1) AS c(slug) WHERE c.slug IS NOT NULL AND memrain_page_tree_denied(c.slug, $2))
$$;

-- A timeline row under a rule: by place, or a page it was taken from fails the full page test.
CREATE OR REPLACE FUNCTION memrain_event_folder_denied(id BIGINT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT memrain_event_place_denied($1, $2)
      OR EXISTS (SELECT 1 FROM memrain_event_pages($1) AS c(slug) WHERE c.slug IS NOT NULL AND memrain_page_tree_denied(c.slug, $2))
$$;

-- A model-written page or take whose recorded inputs fail their tests: a
-- page by the full page test, a take by each input ref's pages, fact and
-- timeline row.
CREATE OR REPLACE FUNCTION memrain_lineage_folder_denied(kind TEXT, id TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN $1 = 'page' THEN memrain_page_tree_denied($2, $3)
    ELSE EXISTS (
      SELECT 1 FROM derived_origin_refs o
       WHERE o.row_kind = $1 AND o.row_id = $2
         AND CASE o.ref_kind
               WHEN 'ref' THEN memrain_ref_denied(o.ref_id, $3) OR memrain_ref_tree_denied(o.ref_id, $3)
               WHEN 'fact' THEN CASE WHEN o.ref_id ~ '^[0-9]{1,18}$' THEN memrain_fact_folder_denied(o.ref_id::bigint, $3) ELSE false END
               WHEN 'timeline' THEN CASE WHEN o.ref_id ~ '^[0-9]{1,18}$' THEN memrain_event_folder_denied(o.ref_id::bigint, $3) ELSE false END
               ELSE false
             END) END
$$;

-- A derived row (fact, timeline row, take, atom, page) under a rule the
-- identity does not pass, by its own place and by everything it came from.
-- The id casts sit behind CASE so a malformed id is never cast.
CREATE OR REPLACE FUNCTION memrain_folder_row_denied(kind TEXT, id TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT CASE $1
    WHEN 'fact' THEN CASE WHEN $2 ~ '^[0-9]{1,18}$' THEN memrain_fact_folder_denied($2::bigint, $3) ELSE false END
    WHEN 'timeline' THEN CASE WHEN $2 ~ '^[0-9]{1,18}$' THEN memrain_event_folder_denied($2::bigint, $3) ELSE false END
    WHEN 'take' THEN CASE WHEN $2 ~ '^[0-9]{1,18}$'
                          THEN EXISTS (SELECT 1 FROM synth_takes t WHERE t.id = $2::bigint
                                          AND (memrain_ref_denied(t.source_ref, $3) OR memrain_ref_tree_denied(t.source_ref, $3)))
                          ELSE false END
                     OR memrain_lineage_folder_denied('take', $2, $3)
    WHEN 'atom' THEN CASE WHEN $2 ~ '^[0-9]{1,18}$'
                          THEN EXISTS (SELECT 1 FROM synth_atoms a WHERE a.id = $2::bigint
                                          AND (memrain_ref_denied(a.source_ref, $3) OR memrain_ref_tree_denied(a.source_ref, $3)))
                          ELSE false END
    WHEN 'page' THEN memrain_ref_denied($2, $3) OR memrain_ref_tree_denied($2, $3)
    ELSE true
  END
$$;

-- A document under a rule the identity does not pass: by its own place, and,
-- for the mirror of a page, by the full page test, so a search hit, a chunk
-- read or a count never shows what the page itself hides.
CREATE OR REPLACE FUNCTION memrain_doc_denied(src TEXT, path TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT memrain_slug_denied($1, memrain_doc_slug($1, $2), $3)
      OR ($2 ~* '^page(-truth)?://' AND EXISTS (
            SELECT 1 FROM pages p
             WHERE p.source_id = COALESCE($1, 'default') AND p.slug = memrain_doc_slug($1, $2)
               AND memrain_page_tree_denied(p.slug, $3)))
$$;
