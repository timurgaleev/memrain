-- 268_loop_extract_reader.sql — how a page was read for promises, and who its owner's speaker is.
--
-- loop_extract_scans.reader: 1 for a page read before this release (the start
-- and the end of a long conversation, no question about the speakers), 2 for
-- one read whole with the owner's speaker label looked for. The extractor
-- (src/core/loops/extract.ts) reads a conversation of reader 1 again once it
-- is past the days promises stay on the list; mail never.
--
-- loop_extract_scans.owner_labels, owner_hash: the labels a stronger model
-- gave as the owner's on a recording that names nobody ("Speaker 1"), empty
-- for nobody, and the revision they were read at. NULL: not asked.
--
-- Changes: three columns, the first with a constant default. No row is
-- rewritten, and the release before writes its rows as reader 1.

ALTER TABLE loop_extract_scans ADD COLUMN IF NOT EXISTS reader SMALLINT NOT NULL DEFAULT 1;
ALTER TABLE loop_extract_scans ADD COLUMN IF NOT EXISTS owner_labels TEXT[];
ALTER TABLE loop_extract_scans ADD COLUMN IF NOT EXISTS owner_hash TEXT;
