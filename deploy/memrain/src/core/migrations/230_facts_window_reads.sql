-- 230_facts_window_reads.sql — resumable fact extraction.
--
-- facts_window_reads: one row per window of a page the extractor read cleanly,
-- keyed by a SHA-256 of what it sent the model (the cleaned window text, the
-- observation date, the speaker, the extractor version and the model). A
-- later run over the same page skips a window whose key is on file, so a run
-- the cost cap cut mid-page resumes at the first unread window, and an edit
-- outside the text the extractor reads costs no call. Text-free: a key, a
-- count and a time. The row goes with its page.
--
-- facts_page_cuts: a page whose last extraction the cap stopped with windows
-- still unread, for the body hash it read. While it stands, the facts that
-- run wrote do not count as the backfill's "already extracted" marker, so the
-- tail is still read. A run that finishes the page deletes it.
--
-- New tables only: no existing table, column, function or trigger changes.

CREATE TABLE IF NOT EXISTS facts_window_reads (
  source_id  TEXT NOT NULL,
  slug       TEXT NOT NULL REFERENCES pages(slug) ON DELETE CASCADE,
  read_key   TEXT NOT NULL CHECK (read_key ~ '^[0-9a-f]{64}$'),
  facts      INTEGER NOT NULL DEFAULT 0 CHECK (facts >= 0),
  read_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, slug, read_key)
);

CREATE INDEX IF NOT EXISTS facts_window_reads_slug_idx ON facts_window_reads (slug);

CREATE TABLE IF NOT EXISTS facts_page_cuts (
  source_id     TEXT NOT NULL,
  slug          TEXT NOT NULL REFERENCES pages(slug) ON DELETE CASCADE,
  content_hash  TEXT NOT NULL,
  cut_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, slug)
);

CREATE INDEX IF NOT EXISTS facts_page_cuts_slug_idx ON facts_page_cuts (slug);
