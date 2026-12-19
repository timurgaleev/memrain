-- 237_synthesis_review_queues.down.sql — undo migration 237.
--
--   bun run src/cli.ts apply-migrations --down 237 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 237_synthesis_review_queues.down.sql
--
-- Drops the relationship-contradiction review list, the owner's standing
-- questions and pins, and the owner's decisions on people candidates. Pages
-- already written stay; after a re-apply the owner adds questions, pins and
-- approvals again, and every relationship pair is judged (and paid for) once
-- more. The folder-rule test of a page's recorded inputs goes back to the one
-- of migration 201: an input that names nothing any more stops counting. It
-- refuses, and changes nothing, unless 237 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 237 THEN
    RAISE EXCEPTION '237 down: migration 237 is not the latest applied migration';
  END IF;
END
$down$;

CREATE OR REPLACE FUNCTION memrain_page_inputs_place_denied(slug TEXT, identity TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM derived_origin_refs o
     WHERE o.row_kind = 'page' AND o.row_id = $1
       AND CASE o.ref_kind
             WHEN 'ref' THEN memrain_ref_denied(o.ref_id, $2)
             WHEN 'fact' THEN CASE WHEN o.ref_id ~ '^[0-9]{1,18}$' THEN memrain_fact_place_denied(o.ref_id::bigint, $2) ELSE false END
             WHEN 'timeline' THEN CASE WHEN o.ref_id ~ '^[0-9]{1,18}$' THEN memrain_event_place_denied(o.ref_id::bigint, $2) ELSE false END
             ELSE false
           END)
$fn$;
DROP FUNCTION IF EXISTS memrain_page_rules_denied(TEXT, TEXT[]);
DROP FUNCTION IF EXISTS memrain_page_own_sources(TEXT);

DROP TABLE IF EXISTS edge_contradiction_proposals;
DROP TABLE IF EXISTS standing_questions;
DROP TABLE IF EXISTS people_candidates;

DELETE FROM migrations WHERE id = 237;
