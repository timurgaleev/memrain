-- 261_page_row_proposals.sql: a page write never changes a more trusted
-- writer's fact or take row, and a deleted page keeps its facts for a restore.
--
-- 1. trust_proposals can name a row of a page's facts or takes table instead
--    of a stored fact (core/fence-guard.ts). `proposed_row` holds what the
--    writer wanted there, NULL when it wanted the row gone; it is cleared when
--    the owner decides, and goes with the page when the page is purged.
--    before_state still holds tiers and hashes only.
-- 2. entity_facts.forgotten_cause admits 'page_delete': the facts of a deleted
--    page, which a restore of the page brings back and its purge deletes.
--
-- The ALTERs take a brief ACCESS EXCLUSIVE lock on both tables; the runner's
-- lock_timeout makes a busy table fail the migration fast.
ALTER TABLE trust_proposals ADD COLUMN IF NOT EXISTS page_slug TEXT REFERENCES pages(slug) ON DELETE CASCADE;
ALTER TABLE trust_proposals ADD COLUMN IF NOT EXISTS fence TEXT;
ALTER TABLE trust_proposals ADD COLUMN IF NOT EXISTS row_num INTEGER;
ALTER TABLE trust_proposals ADD COLUMN IF NOT EXISTS proposed_row JSONB;
ALTER TABLE trust_proposals ALTER COLUMN target_id DROP NOT NULL;

ALTER TABLE trust_proposals DROP CONSTRAINT IF EXISTS trust_proposals_guard_check;
ALTER TABLE trust_proposals ADD CONSTRAINT trust_proposals_guard_check
  CHECK (guard IN ('conflict', 'replaces', 'ontology', 'remote_forget', 'page_row'));

ALTER TABLE trust_proposals DROP CONSTRAINT IF EXISTS trust_proposals_forget_shape;
ALTER TABLE trust_proposals ADD CONSTRAINT trust_proposals_forget_shape CHECK (
  CASE WHEN guard = 'page_row'
    THEN page_slug IS NOT NULL AND row_num IS NOT NULL AND fence IS NOT NULL AND fence IN ('facts', 'takes')
         AND target_id IS NULL AND related_id IS NULL
    ELSE page_slug IS NULL AND row_num IS NULL AND fence IS NULL AND proposed_row IS NULL AND target_id IS NOT NULL
         AND (action = 'forget') = (related_id IS NULL) AND (action = 'forget') = (guard = 'remote_forget')
  END);

-- One pending proposal per wish: a retried write finds it.
CREATE UNIQUE INDEX IF NOT EXISTS trust_proposals_pending_row_idx
  ON trust_proposals (page_slug, fence, row_num, (before_state->'old'->>'hash'), (before_state->'new'->>'hash'))
  WHERE status = 'pending' AND page_slug IS NOT NULL;
CREATE INDEX IF NOT EXISTS trust_proposals_page_idx ON trust_proposals (page_slug) WHERE page_slug IS NOT NULL;

ALTER TABLE entity_facts DROP CONSTRAINT IF EXISTS entity_facts_forgotten_cause_chk;
ALTER TABLE entity_facts ADD CONSTRAINT entity_facts_forgotten_cause_chk
  CHECK (forgotten_cause IS NULL
         OR forgotten_cause IN ('forget', 'supersede', 'consolidate', 'purge', 'page_delete'));
