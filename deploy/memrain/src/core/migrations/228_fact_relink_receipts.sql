-- 228_fact_relink_receipts.sql — what `memrain facts relink --apply` moved.
--
-- The relink (core/facts-relink.ts) moves facts stored under a one-word key no
-- page backs onto the one page the key names, or holds them on the page they
-- were extracted from with the name written into the claim. One row here per
-- applied relink, written in the same transaction as the moves:
--
--   moves   one entry per fact: its id and source, the key and text before,
--           the key and text after, and whether it was held on its page.
--   state   'applied', or 'undone' once `--undo <id>` put every entry back.
--
-- The facts' source is inside `moves`, not in a column: the record outlives a
-- deleted source or a purged fact, and an undo then refuses because the rows
-- it names are gone. A new table only: no existing table, column, function or
-- trigger changes.

CREATE TABLE IF NOT EXISTS fact_relink_receipts (
  id         TEXT PRIMARY KEY CHECK (id ~ '^fr_[0-9a-f]{16}$'),
  plan_hash  TEXT NOT NULL CHECK (plan_hash ~ '^[0-9a-f]{64}$'),
  moves      JSONB NOT NULL CHECK (jsonb_typeof(moves) = 'array'),
  state      TEXT NOT NULL DEFAULT 'applied' CHECK (state IN ('applied', 'undone')),
  actor      TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  undone_at  TIMESTAMPTZ NULL,
  CHECK ((state = 'undone') = (undone_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS fact_relink_receipts_created_idx ON fact_relink_receipts (created_at DESC);
