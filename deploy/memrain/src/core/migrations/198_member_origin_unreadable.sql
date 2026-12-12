-- 198_member_origin_unreadable.sql — rows derived from a source the caller
-- cannot read.
--
-- On a team brain every member's personal source is closed to every other
-- caller (core/member-isolation.ts). A row derived from such a source and
-- stored elsewhere (a fact on a shared person page, a timeline row, a take, a
-- concept page) records its origins in derived_origins (migration 181). The
-- read paths hide it with this test: true when the row has a recorded origin
-- outside the caller's read set. An origin whose source was deleted is in no
-- read set, so on a team brain such rows stay hidden (fail closed); only the
-- operator CLI reads them. A NULL read set never hides anything, and the code
-- passes one only on a team brain, so a personal brain's statements do not
-- change.
--
-- A new function only: no existing table, column, function or trigger changes.
CREATE OR REPLACE FUNCTION memrain_origin_unreadable(kind TEXT, id TEXT, readset TEXT[]) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  -- Positional, so no column a later change brings into scope can shadow them.
  SELECT $3 IS NOT NULL AND EXISTS (
    SELECT 1 FROM derived_origins o
     WHERE o.row_kind = $1 AND o.row_id = $2
       AND NOT (o.origin_source_id = ANY ($3)))
$$;
