-- 202_folder_sources.sql — the `folder` source kind and its sync state.
--
-- A folder source mirrors one directory (a local disk, a mounted network
-- share, a USB drive's mount point) into pages, one per file, read-only:
-- nothing is ever written back to the folder (core/folder-source.ts).
--
-- folder_sources holds where the directory is, which files it takes, and
-- whether it was reachable at the last scan. folder_files holds one row per
-- file seen: the page slug it maps to (kept across edits, so a page keeps its
-- name), the size, mtime and SHA-256 that let a rescan skip an unchanged file,
-- and for a file that has no page, why.
--
-- Same replace-the-CHECK pattern as migrations 012, 113 and 151 for the kind.

ALTER TABLE sources
  DROP CONSTRAINT IF EXISTS sources_kind_check;
ALTER TABLE sources
  ADD CONSTRAINT sources_kind_check
    CHECK (kind IN (
      'vault',
      'memory',
      'webhook',
      'mailbox',
      'calendar',
      'transcript',
      'code',
      'github',
      'chat',
      'meeting',
      'folder',
      'other'
    ));

CREATE TABLE IF NOT EXISTS folder_sources (
  source_id     TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
  root_path     TEXT NOT NULL CHECK (length(root_path) BETWEEN 1 AND 4096),
  include_globs TEXT[] NOT NULL DEFAULT '{}',
  exclude_globs TEXT[] NOT NULL DEFAULT '{}',
  -- pending: never scanned; online: the last scan read the root; offline: the
  -- root was missing, unreadable or empty, and nothing was retired.
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'online', 'offline')),
  last_scan_at  TIMESTAMPTZ,
  last_error    TEXT,
  last_result   JSONB,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS folder_files (
  source_id   TEXT NOT NULL REFERENCES folder_sources(source_id) ON DELETE CASCADE,
  rel_path    TEXT NOT NULL CHECK (length(rel_path) BETWEEN 1 AND 4096),
  slug        TEXT NOT NULL,
  size        BIGINT NOT NULL,
  mtime_ms    BIGINT NOT NULL,
  sha256      TEXT CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
  -- synced: the page holds this content; failed: no page for it (reason says why).
  status      TEXT NOT NULL CHECK (status IN ('synced', 'failed')),
  reason_code TEXT,
  reason      TEXT,
  -- A failure a rescan cannot fix while the file is unchanged (unsupported,
  -- encrypted, too large) is not retried until the file changes.
  retryable   BOOLEAN NOT NULL DEFAULT false,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, rel_path),
  UNIQUE (source_id, slug)
);

CREATE INDEX IF NOT EXISTS folder_files_failed_idx ON folder_files (source_id) WHERE status = 'failed';
