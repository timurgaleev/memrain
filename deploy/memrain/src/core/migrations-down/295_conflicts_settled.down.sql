-- 295_conflicts_settled.down.sql: undo migration 295.
-- What the night decided stays decided: the older facts keep their end, without an Undo in the list.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 295 THEN
    RAISE EXCEPTION '295 down: migration 295 is not the latest applied migration';
  END IF;
END
$down$;

DELETE FROM learned_items WHERE kind = 'conflict_settled';
ALTER TABLE learned_items DROP CONSTRAINT IF EXISTS learned_items_kind_check;
ALTER TABLE learned_items ADD CONSTRAINT learned_items_kind_check
  CHECK (kind IN ('fact_added', 'conflict_found', 'take_proposed', 'page_filled', 'duplicate_to_confirm', 'night_page', 'promise_found'));
DROP INDEX IF EXISTS synth_contradictions_settled_idx;
ALTER TABLE synth_contradictions DROP COLUMN IF EXISTS settled_until;
ALTER TABLE synth_contradictions DROP COLUMN IF EXISTS settled_fact;

DELETE FROM migrations WHERE id = 295;
