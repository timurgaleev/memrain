-- 211_team_scale_indexes.sql — indexes for a team of many members.
--
-- Offboarding a member reads every row of its sources a batch at a time in
-- key order, and deletes them by key in one transaction
-- (core/member-offboarding.ts). Each batch asks for the next rows of one
-- source after the last key read; a (source_id, key) index answers that with
-- a range scan, so a batch costs the same however much the member holds.
-- They cover the tables a long-lived member fills; pages' own (source_id,
-- slug) index already does. Deleting a member's facts clears
-- entity_facts.superseded_by on the facts they replaced (ON DELETE SET NULL),
-- which without an index scans every fact once per deleted fact.
--
-- The connect callback asks whether anyone else connected an address
-- (provider and case-folded label) under a per-address lock; the expression
-- index answers that without reading every account.
--
-- The owner's person page is found among live person pages by email
-- (core/owner-identity.ts); the partial index keeps that to person pages.
--
-- Offboarding from the admin panel runs as a job (core/member-offboard-job.ts).
-- member_offboard_operations records, inside the apply's own transaction,
-- that an operation applied and what it returned: a job requeued after its
-- worker died past that commit finds the row and does nothing again. The
-- partial unique index lets only one offboarding job per member be queued or
-- running at a time.
--
-- They build inside the migration transaction, which blocks writes to these
-- tables while they run: seconds to a minute on a brain of a few hundred
-- thousand chunks.
CREATE INDEX IF NOT EXISTS chunks_source_key_idx ON chunks (source_id, id);
CREATE INDEX IF NOT EXISTS documents_source_key_idx ON documents (source_id, id);
CREATE INDEX IF NOT EXISTS entity_facts_source_key_idx ON entity_facts (source_id, id);
CREATE INDEX IF NOT EXISTS timeline_events_source_key_idx ON timeline_events (source_id, id);
CREATE INDEX IF NOT EXISTS links_source_key_idx ON links (source_id, id);
CREATE INDEX IF NOT EXISTS ingest_log_source_key_idx ON ingest_log (source_id, id);
CREATE INDEX IF NOT EXISTS tags_source_key_idx ON tags (source_id, slug, tag);
CREATE INDEX IF NOT EXISTS page_versions_source_key_idx ON page_versions (source_id, slug, version_n);
CREATE INDEX IF NOT EXISTS page_aliases_source_key_idx ON page_aliases (source_id, alias_norm, slug);
CREATE INDEX IF NOT EXISTS write_gate_holds_source_key_idx ON write_gate_holds (source_id, id);
CREATE INDEX IF NOT EXISTS derived_origins_origin_key_idx ON derived_origins (origin_source_id, row_kind, row_id);
CREATE INDEX IF NOT EXISTS entity_facts_superseded_by_idx ON entity_facts (superseded_by) WHERE superseded_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS connector_accounts_provider_label_idx ON connector_accounts (provider, lower(btrim(account_label)));
CREATE INDEX IF NOT EXISTS pages_live_person_idx ON pages (slug, source_id) WHERE deleted_at IS NULL AND lower(btrim(type)) = 'person';
CREATE TABLE IF NOT EXISTS member_offboard_operations (
  operation_id TEXT PRIMARY KEY,
  member_id    TEXT NOT NULL,
  result       JSONB NOT NULL,
  applied_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS jobs_member_offboard_open_idx ON jobs ((payload->>'member_id'))
  WHERE kind = 'member_offboard' AND status IN ('pending', 'running');
