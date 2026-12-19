-- 231_sources_extract_atoms.sql — a source can keep its documents away from
-- atom extraction.
--
-- `extract_atoms = false` (memrain sources extract-atoms <id> off) leaves every
-- document of that source out of the extract_atoms phase's discovery, before
-- any text is read or sent to a model. The documents stay synced, indexed and
-- searchable. Default true: every existing source keeps today's behaviour.
-- One column only; no existing column, function or trigger changes.

ALTER TABLE sources ADD COLUMN IF NOT EXISTS extract_atoms BOOLEAN NOT NULL DEFAULT true;
