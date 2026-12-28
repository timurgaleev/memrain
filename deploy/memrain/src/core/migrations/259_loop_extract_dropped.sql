-- 259_loop_extract_dropped.sql — how many promises the extractor left out.
--
-- loop_extract_scans.dropped: for the revision a row is about, the items the
-- model named that were not kept, as {reason: count}. The reasons are the
-- code's (DROP_REASONS in src/core/loops/extract.ts) and are checked there, so
-- a new one needs no migration.
--
-- Changes: one column with a constant default. No page is read again: what
-- counts as read is still content_hash, and a row from before says {}.

ALTER TABLE loop_extract_scans ADD COLUMN IF NOT EXISTS dropped JSONB NOT NULL DEFAULT '{}'::jsonb;
