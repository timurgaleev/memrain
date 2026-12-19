-- 234_contacts_source.sql — the `contacts` source kind and its identity reviews.
--
-- A contacts source holds the owner's address book as a connector mirrors it
-- (Google Contacts, Outlook contacts): one person page per contact, carrying
-- its emails and phones. It is the most personal data the brain holds, so
-- a contacts source is always owner-only: the trigger below sets the flag on
-- every insert and update of such a row (and refuses to change its kind),
-- and no member credential, group
-- share or public read ever opens it (core/owner-only.ts). Contacts are
-- outside text like the other connector kinds: memrain_write_trust_tier
-- stamps their pages `external`.
--
-- contact_identity_reviews lists the contacts whose email or phone more than
-- one person page of the brain declares: the connector links a contact page
-- to a person page only on one exact, unique match, and leaves these for the
-- owner (core/connectors/contacts-identity.ts). Slugs only; no value.
--
-- Same replace-the-CHECK pattern as migrations 012, 113, 151, 202 and 203.

ALTER TABLE sources
  DROP CONSTRAINT IF EXISTS sources_kind_check;
ALTER TABLE sources
  ADD CONSTRAINT sources_kind_check
    CHECK (kind IN (
      'vault',
      'memory',
      'webhook',
      'mailbox',
      'calendar',
      'transcript',
      'code',
      'github',
      'chat',
      'meeting',
      'folder',
      'drive',
      'contacts',
      'other'
    ));

CREATE OR REPLACE FUNCTION memrain_write_trust_tier(principal TEXT, target_source TEXT)
RETURNS TEXT
LANGUAGE sql STABLE
SET search_path = pg_catalog, public AS $fn$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM sources s WHERE s.id = target_source
                 AND s.kind IN ('github', 'mailbox', 'calendar', 'webhook', 'chat', 'meeting', 'drive', 'contacts')) THEN 'external'
    WHEN principal IS NULL OR principal IN ('', 'operator') THEN 'owner'
    WHEN principal LIKE 'member:%' THEN 'member'
    ELSE 'agent'
  END
$fn$;

CREATE OR REPLACE FUNCTION memrain_contacts_owner_only() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  -- Its pages stay a contacts source's: a kind change would lift the lock below.
  IF TG_OP = 'UPDATE' AND OLD.kind = 'contacts' AND NEW.kind IS DISTINCT FROM 'contacts' THEN
    RAISE EXCEPTION 'source % holds contacts and stays a contacts source', OLD.id;
  END IF;
  IF NEW.kind = 'contacts' THEN
    NEW.owner_only := true;
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS memrain_contacts_owner_only ON sources;
CREATE TRIGGER memrain_contacts_owner_only BEFORE INSERT OR UPDATE ON sources
  FOR EACH ROW EXECUTE FUNCTION memrain_contacts_owner_only();

CREATE TABLE IF NOT EXISTS contact_identity_reviews (
  source_id    TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  contact_slug TEXT NOT NULL CHECK (char_length(contact_slug) BETWEEN 1 AND 500),
  candidates   TEXT[] NOT NULL CHECK (cardinality(candidates) BETWEEN 2 AND 20),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, contact_slug)
);
