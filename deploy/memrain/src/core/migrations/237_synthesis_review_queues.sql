-- 237_synthesis_review_queues.sql — what the owner reviews or decides for three opt-in synthesis steps.
--
--   edge_contradiction_proposals  pairs of live relationships of one page (two
--       works_at, two located_at) that the utility model judged cannot both
--       hold now (core/synthesis/edge-contradictions.ts). A review list only:
--       no edge is changed or removed. Compatible verdicts are kept too, so the
--       same evidence is never judged (and paid for) twice; a changed
--       relationship has a new evidence hash and is judged again. A malformed
--       answer is kept as 'failed' with its attempt count, so the same evidence
--       is not paid for more than three times. Slugs, the link type, hashes
--       and the verdict only; no page text.
--   standing_questions  the owner's own standing questions for deep synthesis
--       (core/synthesis/deep-synth.ts) and whether the owner pinned the answer
--       standing on its page: a pinned answer is never rewritten by the cycle.
--   people_candidates  the owner's decision on a person named in the owner's
--       mail or chat who has no page yet (core/synthesis/people.ts): approved
--       ones get a private page written, rejected ones are not proposed again.
--       Slugs only.
--
-- It also closes a gap in the folder rules (migration 201): a model-written
-- page whose recorded input no longer resolves to a live page or document of
-- its own sources (the note an atom was taken from was deleted or
-- soft-deleted, a cited document was purged, another source reuses its path) was
-- judged by its own place alone, so an atom page under atoms/ opened to
-- callers the vanished note's folder rule had kept out. Such a page is now
-- judged as one whose inputs are unknown: closed to every caller that fails
-- any rule of its source or of a source it was derived from
-- (memrain_page_rules_denied, the test memrain_model_page_unvouched applies).
-- No existing table, column or trigger changes.

CREATE TABLE IF NOT EXISTS edge_contradiction_proposals (
  id            BIGSERIAL PRIMARY KEY,
  subject_slug  TEXT NOT NULL REFERENCES pages(slug) ON DELETE CASCADE,
  link_type     TEXT NOT NULL CHECK (char_length(link_type) BETWEEN 1 AND 100),
  a_slug        TEXT NOT NULL REFERENCES pages(slug) ON DELETE CASCADE,
  b_slug        TEXT NOT NULL REFERENCES pages(slug) ON DELETE CASCADE,
  evidence_hash TEXT NOT NULL CHECK (char_length(evidence_hash) BETWEEN 1 AND 128),
  verdict       TEXT NOT NULL CHECK (verdict IN ('conflict', 'compatible', 'failed')),
  attempts      INTEGER NOT NULL DEFAULT 1 CHECK (attempts >= 1),
  confidence    DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (confidence >= 0 AND confidence <= 1),
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'dismissed')),
  model_id      TEXT NULL CHECK (model_id IS NULL OR char_length(model_id) <= 200),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at   TIMESTAMPTZ NULL,
  CHECK (a_slug < b_slug),
  UNIQUE (subject_slug, link_type, a_slug, b_slug, evidence_hash)
);

CREATE INDEX IF NOT EXISTS idx_edge_contradiction_proposals_open
  ON edge_contradiction_proposals (created_at DESC) WHERE verdict = 'conflict' AND status = 'open';

CREATE TABLE IF NOT EXISTS standing_questions (
  slug       TEXT PRIMARY KEY CHECK (slug ~ '^synthesis/[a-z0-9-]{1,80}$'),
  question   TEXT NOT NULL CHECK (char_length(question) BETWEEN 1 AND 500),
  pinned     BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS people_candidates (
  slug       TEXT PRIMARY KEY CHECK (slug LIKE 'people/_%' AND char_length(slug) <= 200),
  status     TEXT NOT NULL CHECK (status IN ('approved', 'rejected', 'written')),
  decided_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  written_at TIMESTAMPTZ NULL,
  attempts   INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0)
);

-- Whether the identity fails any rule of the page's source or of a source it
-- was derived from, or the page sits in (or derives from) a participant-shared
-- source and the identity is not the owner: the second half of
-- memrain_model_page_unvouched (migration 226), on its own.
CREATE OR REPLACE FUNCTION memrain_page_rules_denied(slug TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM pages p JOIN access_rules r
                   ON r.source_id = p.source_id
                   OR r.source_id IN (SELECT d.origin_source_id FROM derived_origins d WHERE d.row_kind = 'page' AND d.row_id = p.slug)
                  WHERE p.slug = $1 AND NOT COALESCE(r.readers && $2, false))
      OR (EXISTS (SELECT 1 FROM pages p JOIN meeting_participant_sources ps
                    ON ps.source_id = p.source_id
                    OR ps.source_id IN (SELECT d.origin_source_id FROM derived_origins d WHERE d.row_kind = 'page' AND d.row_id = p.slug)
                   WHERE p.slug = $1)
          AND NOT COALESCE(('member:' || (SELECT btrim(c.value) FROM config c WHERE c.key = 'access.owner_member')) = ANY($2), false))
$$;

-- A page's own source and every source it was derived from: where its
-- recorded inputs may live.
CREATE OR REPLACE FUNCTION memrain_page_own_sources(slug TEXT) RETURNS SETOF TEXT
LANGUAGE sql STABLE AS $$
  SELECT p.source_id FROM pages p WHERE p.slug = $1
  UNION SELECT g.origin_source_id FROM derived_origins g WHERE g.row_kind = 'page' AND g.row_id = $1
$$;

-- One page's own record by place: an input ref, fact or timeline row it read
-- under a rule the identity does not pass, or an input ref that names no live
-- page and no live document of the page's own source or a source it was
-- derived from (judged by every rule of the page's sources).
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
