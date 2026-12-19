-- 236_entity_merges.sql — a durable record of every page merge, for undo.
--
-- A merge (core/entity-merge.ts: `memrain merge`, `memrain dedupe confirm`,
-- `memrain dedupe auto`) folds one page into another: it re-points the
-- folded page's facts, links, timeline rows, tags and aliases, drops the
-- rows that would collide, soft-deletes the folded page and records a
-- redirect. One row here per merge holds what that changed, row by row (the
-- old values of the columns that changed with the row as the merge left it,
-- every dropped row whole, every added row whole), so `memrain dedupe undo <id>` can put each row back
-- exactly, and refuse when a later write changed one of them. A new table
-- only: no existing table, column, function or trigger changes.

CREATE TABLE IF NOT EXISTS entity_merges (
  id              BIGSERIAL PRIMARY KEY,
  source_id       TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  from_slug       TEXT NOT NULL,
  to_slug         TEXT NOT NULL CHECK (to_slug <> from_slug),
  merged_by       TEXT,
  changes         JSONB NOT NULL,
  stub_deleted_at TIMESTAMPTZ NOT NULL,
  merged_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  undone_at       TIMESTAMPTZ,
  undone_by       TEXT
);

CREATE INDEX IF NOT EXISTS entity_merges_source_slugs_idx ON entity_merges (source_id, from_slug, to_slug);
