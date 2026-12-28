-- 261_page_row_proposals.down.sql: undo migration 261.
--
--   bun run src/cli.ts apply-migrations --down 261 --yes
--
-- Refuses while a proposal on a page row awaits a decision. Decided ones go;
-- the pages stay as the decisions left them. Facts kept for a deleted page are
-- deleted, as the release before 261 did at the page_delete itself: restoring
-- such a page projects the facts its body still lists.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 261 THEN
    RAISE EXCEPTION '261 down: migration 261 is not the latest applied migration';
  END IF;
  IF EXISTS (SELECT 1 FROM trust_proposals WHERE guard = 'page_row' AND status = 'pending') THEN
    RAISE EXCEPTION '261 down: proposals on page rows await a decision; accept or reject them first (memrain trust proposals)';
  END IF;
END
$down$;

DELETE FROM entity_facts WHERE forgotten_cause = 'page_delete';
ALTER TABLE entity_facts DROP CONSTRAINT IF EXISTS entity_facts_forgotten_cause_chk;
ALTER TABLE entity_facts ADD CONSTRAINT entity_facts_forgotten_cause_chk
  CHECK (forgotten_cause IS NULL
         OR forgotten_cause IN ('forget', 'supersede', 'consolidate', 'purge'));

DELETE FROM trust_proposals WHERE guard = 'page_row';
DROP INDEX IF EXISTS trust_proposals_pending_row_idx;
DROP INDEX IF EXISTS trust_proposals_page_idx;
ALTER TABLE trust_proposals DROP CONSTRAINT IF EXISTS trust_proposals_forget_shape;
ALTER TABLE trust_proposals DROP CONSTRAINT IF EXISTS trust_proposals_guard_check;
ALTER TABLE trust_proposals DROP COLUMN IF EXISTS page_slug;
ALTER TABLE trust_proposals DROP COLUMN IF EXISTS fence;
ALTER TABLE trust_proposals DROP COLUMN IF EXISTS row_num;
ALTER TABLE trust_proposals DROP COLUMN IF EXISTS proposed_row;
ALTER TABLE trust_proposals ALTER COLUMN target_id SET NOT NULL;
ALTER TABLE trust_proposals ADD CONSTRAINT trust_proposals_guard_check
  CHECK (guard IN ('conflict', 'replaces', 'ontology', 'remote_forget'));
ALTER TABLE trust_proposals ADD CONSTRAINT trust_proposals_forget_shape
  CHECK ((action = 'forget') = (related_id IS NULL) AND (action = 'forget') = (guard = 'remote_forget'));
DELETE FROM migrations WHERE id = 261;
