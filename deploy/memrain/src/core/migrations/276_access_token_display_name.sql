-- 276_access_token_display_name.sql — a key carries the name its person gave it.
--
-- access_tokens.name identifies a key: the request log, the spend ledger and
-- the collection grants all refer to it, so it never changes. display_name is
-- what the panels show in its place, and may be changed at any time. NULL shows
-- `name`, as before.
--
-- Changes: one column, NULL on every row there is.

ALTER TABLE access_tokens ADD COLUMN IF NOT EXISTS display_name text;
ALTER TABLE access_tokens DROP CONSTRAINT IF EXISTS access_tokens_display_name;
ALTER TABLE access_tokens ADD CONSTRAINT access_tokens_display_name CHECK (length(display_name) BETWEEN 1 AND 100);
