-- 233_learned_items.sql — the "what the brain learned" note and its decisions.
--
-- One row per thing a background run produced that the owner may want to
-- keep or undo (core/learning/learned.ts): a fact an extractor saved, a pair
-- of claims the contradiction probe flagged, a take the cycle proposed, a page
-- the enrichment pass filled in, or two people pages that look like one
-- person. Pointers only: a row names its target (kind + target_key) and never
-- copies the target's text; the learned read joins each pointer to its live
-- target, so a forgotten, deleted or decided target drops out of the note.
--
--   state  pending until the owner keeps it (or answers a question), or
--          undoes it through the owning path (forget, revert, reject).
--
-- The unique key keeps two reads from recording one target twice. A new
-- table only: no existing table, column, function or trigger changes.

CREATE TABLE IF NOT EXISTS learned_items (
  id           BIGSERIAL PRIMARY KEY,
  source_id    TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('fact_added', 'conflict_found', 'take_proposed', 'page_filled', 'duplicate_to_confirm')),
  target_key   TEXT NOT NULL CHECK (char_length(target_key) BETWEEN 1 AND 600),
  subject_slug TEXT NULL,
  detail       JSONB NULL CHECK (detail IS NULL OR jsonb_typeof(detail) = 'object'),
  happened_at  TIMESTAMPTZ NOT NULL,
  state        TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'kept', 'undone', 'answered')),
  decided_at   TIMESTAMPTZ NULL,
  decided_by   TEXT NULL,
  note         TEXT NULL CHECK (note IS NULL OR char_length(note) <= 500),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT learned_items_target_uniq UNIQUE (kind, source_id, target_key),
  CHECK ((state = 'pending') = (decided_at IS NULL))
);

CREATE INDEX IF NOT EXISTS learned_items_state_happened_idx ON learned_items (state, happened_at DESC);
