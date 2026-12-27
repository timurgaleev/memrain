-- 257_member_preferences.sql — a person's own names and private senders.
--
-- members.own_names: the names people call this person by, beside the display
-- name. They mark which promises and messages are this person's own, in this
-- person's mail and conversations only.
-- members.private_senders: addresses and @domains whose mail no model reads
-- in the mail accounts this person connected, added to the brain's own list
-- (MEMRAIN_CONNECTOR_PRIVATE_SENDERS) and never taken from it.
-- members.preferences_rev goes up with every change of either list, so a page
-- saved from an older reading is refused.
--
-- A person marked removed keeps neither list, whichever write marks them: the
-- trigger clears both in the same statement.
--
-- Changes: three columns with constant defaults, one function, one trigger.
-- No existing row's data changes.

ALTER TABLE members ADD COLUMN IF NOT EXISTS own_names TEXT[] NOT NULL DEFAULT '{}'
  CHECK (cardinality(own_names) <= 20 AND array_position(own_names, NULL) IS NULL);
ALTER TABLE members ADD COLUMN IF NOT EXISTS private_senders TEXT[] NOT NULL DEFAULT '{}'
  CHECK (cardinality(private_senders) <= 200 AND array_position(private_senders, NULL) IS NULL);
ALTER TABLE members ADD COLUMN IF NOT EXISTS preferences_rev INT NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION memrain_member_preferences_clear() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  NEW.own_names := '{}';
  NEW.private_senders := '{}';
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS memrain_member_preferences_clear ON members;
CREATE TRIGGER memrain_member_preferences_clear BEFORE UPDATE OF status ON members
  FOR EACH ROW WHEN (NEW.status = 'removed') EXECUTE FUNCTION memrain_member_preferences_clear();
