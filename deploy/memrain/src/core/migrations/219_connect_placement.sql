-- 219_connect_placement.sql — a connect that also places its source in a collection.
--
-- In collections mode the owner connecting an account into a source that sits
-- in no collection chooses one (or keeps it private) before being sent to the
-- provider. The choice and its approval ride on the connect state: the
-- collection (NULL with a revision set: keep it private), the access revision
-- the owner's preview showed, and whether the admin session held a fresh
-- step-up when the placement widened a read. The callback places the source
-- in the transaction that creates the account, only while access_state.revision
-- still equals place_expected_revision; a kept-private one only while the
-- source still sits in no collection (core/connectors/oauth-connect.ts). Both
-- NULL on every other state.

ALTER TABLE connector_oauth_states ADD COLUMN IF NOT EXISTS place_collection_id TEXT NULL;
ALTER TABLE connector_oauth_states ADD COLUMN IF NOT EXISTS place_expected_revision BIGINT NULL;
ALTER TABLE connector_oauth_states ADD COLUMN IF NOT EXISTS place_step_up BOOLEAN NOT NULL DEFAULT FALSE;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'connector_oauth_states_placement') THEN
    ALTER TABLE connector_oauth_states ADD CONSTRAINT connector_oauth_states_placement
      CHECK ((place_collection_id IS NULL OR place_expected_revision IS NOT NULL)
         AND (place_expected_revision IS NULL OR admin_session_hash IS NOT NULL));
  END IF;
END $$;
