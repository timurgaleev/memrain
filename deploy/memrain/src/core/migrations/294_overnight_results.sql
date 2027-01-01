-- 294_overnight_results.sql: what the night wrote, and from what.
--
--   answer_evidence  a fingerprint of the notes an overnight answer was written from. A question is paid for again only
--                    when the fingerprint changed. Goes with its page.
--   synth_contradictions.reviewed_at
--                    when a person said both sides are right. NULL: nobody has answered yet.
--   learned_items    two more kinds: a page the night wrote, and a promise read out of a message; and how often a
--                    connected app opened the page of an item.
--   standing_questions
--                    a question may belong to a member (member_id; NULL: the owner), goes with them, and remembers when
--                    it was last looked at, so every person's questions get their turn. The name of a member's answer
--                    page ends with their own source, which is longer than 80 characters allow.

CREATE TABLE IF NOT EXISTS answer_evidence (
  slug          TEXT PRIMARY KEY REFERENCES pages(slug) ON DELETE CASCADE,
  evidence_hash TEXT NOT NULL,
  answered_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE synth_contradictions ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ NULL;

ALTER TABLE learned_items ADD COLUMN IF NOT EXISTS opens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE learned_items DROP CONSTRAINT IF EXISTS learned_items_kind_check;
ALTER TABLE learned_items ADD CONSTRAINT learned_items_kind_check
  CHECK (kind IN ('fact_added', 'conflict_found', 'take_proposed', 'page_filled', 'duplicate_to_confirm', 'night_page', 'promise_found'));
CREATE INDEX IF NOT EXISTS learned_items_page_idx ON learned_items (subject_slug) WHERE kind IN ('page_filled', 'night_page');

ALTER TABLE standing_questions ADD COLUMN IF NOT EXISTS member_id TEXT NULL REFERENCES members(id) ON DELETE CASCADE;
ALTER TABLE standing_questions ADD COLUMN IF NOT EXISTS asked_at TIMESTAMPTZ NULL;
ALTER TABLE standing_questions DROP CONSTRAINT IF EXISTS standing_questions_slug_check;
ALTER TABLE standing_questions ADD CONSTRAINT standing_questions_slug_check CHECK (slug ~ '^synthesis/[a-z0-9-]{1,200}$');
CREATE INDEX IF NOT EXISTS standing_questions_member_idx ON standing_questions (member_id) WHERE member_id IS NOT NULL;
