-- 262_secret_marker_key.sql — the key behind the fingerprint a redaction
-- marker shows.
--
-- A marker carried the first 16 hex digits of the secret's SHA-256, which lets
-- a reader of the page test guesses offline. From this version it carries an
-- HMAC of them under this key (src/core/secret-marker-key.ts). Markers stored
-- before are rewritten once, in the background, after the server started
-- (src/core/marker-restamp.ts); `restamped_at` says when that finished.
--
-- Changes: one table with one row. No existing row's data changes here. No
-- reader, export or admin screen returns the key; a copy of the whole database
-- holds it.

CREATE TABLE IF NOT EXISTS secret_marker_key (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  key          TEXT NOT NULL CHECK (length(key) = 64),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  restamped_at TIMESTAMPTZ
);

INSERT INTO secret_marker_key (id, key)
VALUES (1, replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
ON CONFLICT (id) DO NOTHING;
