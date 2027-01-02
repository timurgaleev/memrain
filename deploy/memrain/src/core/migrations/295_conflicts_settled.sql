-- 295_conflicts_settled.sql: disagreements the night decides by their dates (core/conflict-settle.ts).
--
--   synth_contradictions.settled_fact, settled_until
--                    the older fact the night ended, and the day it ended it on. NULL: nobody, or a person, decided.
--   learned_items    one more kind: such a decision, listed with an Undo.
--   Two figures read from one page on one day are two figures, not a disagreement (two offers, a price and a total).
--   The questions written about such pairs are removed; the facts stay.

ALTER TABLE synth_contradictions ADD COLUMN IF NOT EXISTS settled_fact BIGINT NULL;
ALTER TABLE synth_contradictions ADD COLUMN IF NOT EXISTS settled_until DATE NULL;
CREATE INDEX IF NOT EXISTS synth_contradictions_settled_idx ON synth_contradictions (settled_fact) WHERE settled_fact IS NOT NULL;

ALTER TABLE learned_items DROP CONSTRAINT IF EXISTS learned_items_kind_check;
ALTER TABLE learned_items ADD CONSTRAINT learned_items_kind_check
  CHECK (kind IN ('fact_added', 'conflict_found', 'conflict_settled', 'take_proposed', 'page_filled', 'duplicate_to_confirm', 'night_page', 'promise_found'));

DELETE FROM synth_contradictions c
 USING entity_facts a, entity_facts b
 WHERE c.prompt_version = 'claim-values-v1' AND c.reviewed_at IS NULL
   AND a.id::text = c.a_ref AND b.id::text = c.b_ref
   AND a.valid_from = b.valid_from
   AND COALESCE(a.source_markdown_slug, a.source_slug) = COALESCE(b.source_markdown_slug, b.source_slug);
