-- 267_open_loops_later.sql — "Later", "Still open?" and a second try at an unreadable answer.
--
-- open_loops.snoozed_until: the owner asked to see the loop again from this
-- moment on. Until then the morning digest leaves it out, unless something
-- newer than kept_at was written in its thread. NULL: never postponed.
--
-- open_loops.asked_at: when a delivered digest asked the owner whether a
-- promise nobody followed up is still open. The freshness close sets such a
-- promise aside only some days after it. NULL: not asked.
--
-- loop_extract_scans.attempts: how often the page was read at this revision
-- without a usable answer; a rejected revision is read again a few times.
--
-- Changes: three columns. No existing row changes meaning.

ALTER TABLE open_loops ADD COLUMN IF NOT EXISTS snoozed_until TIMESTAMPTZ;
ALTER TABLE open_loops ADD COLUMN IF NOT EXISTS asked_at TIMESTAMPTZ;
ALTER TABLE loop_extract_scans ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 1;
