-- 250_open_loops_kept_at.sql — the owner's Bring back holds against the freshness close.
--
-- open_loops.kept_at: when the owner last put the loop back on the list
-- (Bring back, `memrain waiting reopen`, loops_update reopen, a Telegram Undo).
-- The freshness close (core/loops/freshness.ts) leaves a promise or decision
-- read out of a page alone while kept_at is not older than its last activity:
-- a later revision of the page that names the item again moves the activity
-- past it, and from then on the item counts from that revision. NULL: never
-- brought back.
--
-- Changes: one nullable column. No existing row changes.

ALTER TABLE open_loops ADD COLUMN IF NOT EXISTS kept_at TIMESTAMPTZ;
