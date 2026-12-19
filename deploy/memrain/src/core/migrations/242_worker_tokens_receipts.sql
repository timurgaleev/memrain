-- 242_worker_tokens_receipts.sql — scoped worker tokens and their receipts.
--
-- A worker token is a personal access token for a short job: read-only, bound
-- to its sources, on the `lookup` tool surface (search, query, page_get,
-- get_chunks) and expiring at expires_at (`memrain auth worker`). Existing
-- tokens keep expires_at NULL and never expire, as before.
--
-- retrieval_receipts: one row per lookup a worker token made: the tool and
-- the page slugs it returned (at most 50), never the query or page text. Rows
-- older than 90 days are trimmed as new ones are written.
--
-- Changes: one nullable column on access_tokens, and its tool_surface check
-- also admits 'lookup'. No existing row changes.

ALTER TABLE access_tokens ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NULL;

ALTER TABLE access_tokens DROP CONSTRAINT IF EXISTS access_tokens_tool_surface_chk;
ALTER TABLE access_tokens ADD CONSTRAINT access_tokens_tool_surface_chk
  CHECK (tool_surface IN ('full', 'starter', 'verbs', 'lookup'));

CREATE TABLE IF NOT EXISTS retrieval_receipts (
  id            BIGSERIAL PRIMARY KEY,
  principal     TEXT NOT NULL CHECK (char_length(principal) BETWEEN 1 AND 200),
  token_name    TEXT NULL CHECK (token_name IS NULL OR char_length(token_name) <= 200),
  tool          TEXT NOT NULL CHECK (tool ~ '^[a-z_]{1,40}$'),
  source_ids    TEXT[] NULL,
  slugs         TEXT[] NOT NULL DEFAULT '{}' CHECK (cardinality(slugs) <= 50),
  result_count  INTEGER NOT NULL CHECK (result_count >= 0),
  ok            BOOLEAN NOT NULL,
  at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS retrieval_receipts_principal_at_idx ON retrieval_receipts (principal, at DESC);
