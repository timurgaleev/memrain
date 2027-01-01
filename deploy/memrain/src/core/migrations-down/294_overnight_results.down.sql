-- 294_overnight_results.down.sql: undo migration 294.
-- Every saved question is asked (and paid for) once more after a re-apply, the questions of members are gone, and two
-- statements a person called both right are shown again. Pages the night wrote stay.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 294 THEN
    RAISE EXCEPTION '294 down: migration 294 is not the latest applied migration';
  END IF;
END
$down$;

DELETE FROM standing_questions WHERE member_id IS NOT NULL OR char_length(slug) > 90;
DROP INDEX IF EXISTS standing_questions_member_idx;
ALTER TABLE standing_questions DROP CONSTRAINT IF EXISTS standing_questions_slug_check;
ALTER TABLE standing_questions ADD CONSTRAINT standing_questions_slug_check CHECK (slug ~ '^synthesis/[a-z0-9-]{1,80}$');
ALTER TABLE standing_questions DROP COLUMN IF EXISTS asked_at;
ALTER TABLE standing_questions DROP COLUMN IF EXISTS member_id;

DELETE FROM learned_items WHERE kind IN ('night_page', 'promise_found');
DROP INDEX IF EXISTS learned_items_page_idx;
ALTER TABLE learned_items DROP CONSTRAINT IF EXISTS learned_items_kind_check;
ALTER TABLE learned_items ADD CONSTRAINT learned_items_kind_check
  CHECK (kind IN ('fact_added', 'conflict_found', 'take_proposed', 'page_filled', 'duplicate_to_confirm'));
ALTER TABLE learned_items DROP COLUMN IF EXISTS opens;
ALTER TABLE synth_contradictions DROP COLUMN IF EXISTS reviewed_at;
DROP TABLE IF EXISTS answer_evidence;

DELETE FROM migrations WHERE id = 294;
