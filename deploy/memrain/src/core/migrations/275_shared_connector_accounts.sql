-- 275_shared_connector_accounts.sql — an account of the owner's can belong to the organisation.
--
-- connector_accounts.shared: the owner said in Admin that this account is the
-- organisation's and not a personal one. It is a label for the list of
-- accounts and nothing else: who reads an account is decided by its source, as
-- before, and no query on access reads this column. An account a member
-- connected is that member's, so it can never carry it.
--
-- connector_oauth_states.shared: a connect started with "Add a shared account"
-- keeps that choice until the provider sends the browser back. Only a state of
-- the admin panel's session may hold it.
--
-- Changes: two columns, false on every row there is, and one CHECK on each table.

ALTER TABLE connector_accounts ADD COLUMN IF NOT EXISTS shared boolean NOT NULL DEFAULT false;
ALTER TABLE connector_accounts DROP CONSTRAINT IF EXISTS connector_accounts_shared;
ALTER TABLE connector_accounts ADD CONSTRAINT connector_accounts_shared CHECK (NOT shared OR member_id IS NULL);

ALTER TABLE connector_oauth_states ADD COLUMN IF NOT EXISTS shared boolean NOT NULL DEFAULT false;
ALTER TABLE connector_oauth_states DROP CONSTRAINT IF EXISTS connector_oauth_states_shared;
ALTER TABLE connector_oauth_states ADD CONSTRAINT connector_oauth_states_shared CHECK (NOT shared OR admin_session_hash IS NOT NULL);
