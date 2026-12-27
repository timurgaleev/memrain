-- 258_connector_deletion_proof.sql — how a deletion that waits is settled.
--
-- An item missing at its provider waits as `mass_delete`, and a later sync
-- run asks the provider about it (src/core/connectors/settle-held.ts).
-- connector_items.deletion_evidence: what the row was marked on. `explicit`,
-- the provider said the item is deleted; `absent`, it was only missing; null,
-- marked before this migration.
-- connector_items.proof_state: what came of asking. Null, still to be asked;
-- `access_lost`, the provider does not let the account see whether it is gone,
-- so a person decides; `kept`, a person said to keep the page.
-- connector_items.proof_tries: how often in a row the provider gave no answer.
--
-- Changes: three columns, nullable or with a constant default. No existing
-- row's data changes: a deletion that waits already is asked about like a new
-- one.

ALTER TABLE connector_items ADD COLUMN IF NOT EXISTS deletion_evidence TEXT CHECK (deletion_evidence IN ('explicit', 'absent'));
ALTER TABLE connector_items ADD COLUMN IF NOT EXISTS proof_state TEXT CHECK (proof_state IN ('access_lost', 'kept'));
ALTER TABLE connector_items ADD COLUMN IF NOT EXISTS proof_tries SMALLINT NOT NULL DEFAULT 0;
