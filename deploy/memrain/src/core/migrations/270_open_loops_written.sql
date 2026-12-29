-- 270_open_loops_written.sql — promises and to-dos read out of notes and documents.
--
-- open_loops.kind says what kind of page an item was read out of. The extractor
-- now also reads a person's own notes and their chats with an AI assistant
-- (`note`) and the documents of a connected drive (`file`):
-- core/loops/written.ts.
--
-- Changes: one check constraint, widened. No row changes.

ALTER TABLE open_loops DROP CONSTRAINT IF EXISTS open_loops_kind_check;
ALTER TABLE open_loops ADD CONSTRAINT open_loops_kind_check CHECK (kind IN ('mail', 'chat', 'calendar', 'meeting', 'note', 'file'));
