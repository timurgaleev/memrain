-- 274_owner_app_placement.sql — a connect the owner starts in the everyday panel records where its source stays.
--
-- connector_oauth_states.place_*: until now only a state of the admin panel's
-- session kept what was approved at the start (migration 219). The owner's
-- connect from /app keeps it too, so a source that was placed in a collection
-- meanwhile refuses the account instead of showing it to that collection's
-- readers. Such a state carries the owner's principal; no other state of a
-- member's session does (core/connectors/oauth-connect.ts), and none of those
-- may hold a placement, as before.
--
-- Changes: one CHECK is replaced by a wider one. No row changes.

ALTER TABLE connector_oauth_states DROP CONSTRAINT IF EXISTS connector_oauth_states_placement;
ALTER TABLE connector_oauth_states ADD CONSTRAINT connector_oauth_states_placement
  CHECK ((place_collection_id IS NULL OR place_expected_revision IS NOT NULL)
     AND (place_expected_revision IS NULL OR admin_session_hash IS NOT NULL OR principal_ref = 'admin:operator'));
