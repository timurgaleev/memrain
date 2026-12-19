-- 238_page_version_prunes.sql — a record of each owner-run version history prune.
--
-- `memrain pages versions prune --apply` (core/page-version-prune.ts) deletes
-- saved page versions the owner approved in a preview, after writing every one
-- of them to a restorable export file. One row per apply records when it ran,
-- how many versions and bytes it removed, the approved plan hash and the
-- export's path and checksum, so `memrain doctor` can say that history was
-- pruned and where its undo lives. Counts, a hash and a path only; no page
-- text.
--
-- page_version_pruned_hashes keeps the content hash, number and write time of
-- every pruned version per page, so an explicit purge of the page later still
-- tombstones that content (pages-purge.ts reads it next to the kept versions),
-- and `page_get known_as_of` refuses a time whose version was pruned instead
-- of answering with an older one. Hashes and times only.
--
-- New tables only: no existing table, column, function or trigger changes.

CREATE TABLE IF NOT EXISTS page_version_prunes (
  id            BIGSERIAL PRIMARY KEY,
  pruned_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  pages         INTEGER NOT NULL CHECK (pages >= 0),
  versions      INTEGER NOT NULL CHECK (versions >= 0),
  bytes         BIGINT NOT NULL CHECK (bytes >= 0),
  plan_hash     TEXT NOT NULL CHECK (char_length(plan_hash) BETWEEN 1 AND 128),
  export_file   TEXT NOT NULL CHECK (char_length(export_file) BETWEEN 1 AND 4096),
  export_sha256 TEXT NOT NULL CHECK (export_sha256 ~ '^[0-9a-f]{64}$')
);

CREATE TABLE IF NOT EXISTS page_version_pruned_hashes (
  slug          TEXT NOT NULL REFERENCES pages(slug) ON DELETE CASCADE,
  content_hash  TEXT NOT NULL CHECK (char_length(content_hash) BETWEEN 1 AND 128),
  written_at    TIMESTAMPTZ NOT NULL,
  version_n     INTEGER NOT NULL,
  prune_id      BIGINT NOT NULL REFERENCES page_version_prunes(id) ON DELETE CASCADE,
  PRIMARY KEY (slug, version_n)
);
