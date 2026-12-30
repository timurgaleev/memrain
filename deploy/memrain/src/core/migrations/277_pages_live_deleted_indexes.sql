-- 277_pages_live_deleted_indexes.sql: find pages by name, live or deleted, without
-- reading the table.
--
-- Whether a fact may be shown depends on whether its page is deleted, and the counts
-- on Home and in the graph go over every live page. Each read the whole `pages`
-- table with its texts for that, which takes seconds on a brain with tens of
-- thousands of pages and a small database.
--
-- Plain CREATE INDEX, no CONCURRENTLY: migrations apply in one transaction per
-- file, and the runner's lock_timeout bounds the wait on a busy table.
--
-- Changes: two indexes, no row.

CREATE INDEX IF NOT EXISTS pages_live_slug_idx ON pages (slug, source_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS pages_deleted_slug_idx ON pages (slug, source_id) WHERE deleted_at IS NOT NULL;
