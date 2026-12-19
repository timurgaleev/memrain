-- 235_loop_extract_scans.sql — which revision of a thread page the loops extractor read.
--
-- The opt-in loops extractor (core/loops/extract.ts, MEMRAIN_LOOPS_EXTRACT)
-- asks the utility model once per revision of a mail thread page for the
-- commitments and pending decisions in it. One row per page records the
-- content hash it last read and the outcome, so an unchanged page is never
-- paid for twice and a changed one is a new question. Hashes and counts
-- only; no thread text. A new table only: no existing table, column,
-- function or trigger changes.

CREATE TABLE IF NOT EXISTS loop_extract_scans (
  source_id    TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  page_slug    TEXT NOT NULL REFERENCES pages(slug) ON DELETE CASCADE,
  content_hash TEXT NOT NULL CHECK (char_length(content_hash) BETWEEN 1 AND 128),
  outcome      TEXT NOT NULL CHECK (outcome IN ('extracted', 'empty', 'rejected')),
  loops        INTEGER NOT NULL DEFAULT 0 CHECK (loops >= 0),
  scanned_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, page_slug)
);
