-- 199_member_evidence_origins.sql — what a stored answer read, and where a
-- raw payload came from.
--
-- On a team brain a stored chat answer or a share link is shown only while
-- its owner can still read everything the answer was built from, not only
-- what it cites (core/chat/chat-access.ts). chat_answer_evidence keeps that
-- set per answer: page and document refs, take keys, fact and timeline ids.
-- An answer stored before this migration has no row and is withheld on a
-- team brain.
--
-- raw_data rows are keyed by page slug only, so a payload would follow its
-- slug to whatever page holds it later. raw_data_origins records the source
-- of the page a payload was written to; on a team brain a read needs that
-- source readable (core/raw-data.ts), and a payload with no record is read
-- only by the operator and the owner.
--
-- New tables only: no existing table, column, function or trigger changes.
CREATE TABLE IF NOT EXISTS chat_answer_evidence (
  message_id  BIGINT PRIMARY KEY REFERENCES chat_messages(id) ON DELETE CASCADE,
  pages       TEXT[] NOT NULL DEFAULT '{}',
  takes       TEXT[] NOT NULL DEFAULT '{}',
  facts       BIGINT[] NOT NULL DEFAULT '{}',
  events      BIGINT[] NOT NULL DEFAULT '{}',
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS raw_data_origins (
  raw_data_id BIGINT PRIMARY KEY REFERENCES raw_data(id) ON DELETE CASCADE,
  source_id   TEXT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS raw_data_origins_source_idx ON raw_data_origins (source_id);
