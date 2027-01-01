-- 293_learned_items_shown.sql: when the owner's agent first listed an item of the learned note.
--
-- The nightly cycle now records the items, so a session can start with one line that says how many are new. An item is
-- new until the note listed it. NULL for every item there is today: the next list stamps them.

ALTER TABLE learned_items ADD COLUMN IF NOT EXISTS shown_at TIMESTAMPTZ NULL;
