-- 204_webhook_tokens.sql — inbound webhook URLs and the order of their events.
--
-- Some apps (VoiceNotes) post webhooks with no signature and no auth header:
-- the URL is the only secret. webhook_tokens holds one row per integration
-- with the SHA-256 of the token in that URL, never the token itself
-- (core/webhooks/tokens.ts). A rotation keeps the previous hash valid until
-- previous_expires_at, so the sending app can be switched over without a gap;
-- a revocation ends both at once.
--
-- webhook_recordings pins each external record (a VoiceNotes recording) to
-- one page, so a record keeps its page across days. The order of its events
-- is recorded on the page itself, in the same write as the body
-- (core/webhooks/voicenotes-job.ts).

CREATE TABLE IF NOT EXISTS webhook_tokens (
  integration         TEXT PRIMARY KEY CHECK (integration IN ('voicenotes')),
  source_id           TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  token_hash          TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  previous_hash       TEXT UNIQUE CHECK (previous_hash IS NULL OR previous_hash ~ '^[0-9a-f]{64}$'),
  previous_expires_at TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  rotated_at          TIMESTAMPTZ,
  last_used_at        TIMESTAMPTZ,
  revoked_at          TIMESTAMPTZ,
  CHECK ((previous_hash IS NULL) = (previous_expires_at IS NULL))
);

CREATE TABLE IF NOT EXISTS webhook_recordings (
  integration TEXT NOT NULL CHECK (integration IN ('voicenotes')),
  source_id   TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL CHECK (length(external_id) BETWEEN 1 AND 128),
  slug        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (integration, source_id, external_id),
  -- One recording per page: ids the slug key folds together get distinct slugs.
  UNIQUE (integration, source_id, slug)
);
