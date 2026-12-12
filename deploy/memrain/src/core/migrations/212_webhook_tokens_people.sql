-- 212_webhook_tokens_people.sql — each person has their own VoiceNotes URL.
--
-- webhook_tokens held one URL per integration, the owner's. A member now makes
-- her own from /app, and it writes only into her personal source
-- (core/webhooks/tokens.ts). member_id names the member a URL belongs to,
-- NULL the owner; owner_key is 'operator' or 'member:<id>', and the key
-- becomes (integration, owner_key): one URL per person and integration. The
-- owner's existing row is not touched, so his URL keeps working as it was.
--
-- A member's URL stays while she is disabled but answers 404 until she is
-- enabled again; a handover revokes it and an erasure deletes it.

ALTER TABLE webhook_tokens ADD COLUMN IF NOT EXISTS member_id TEXT NULL REFERENCES members(id);
ALTER TABLE webhook_tokens ADD COLUMN IF NOT EXISTS owner_key TEXT NOT NULL DEFAULT 'operator';

DO $$
DECLARE pk TEXT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'webhook_tokens'::regclass AND conname = 'webhook_tokens_owner_212') THEN
    ALTER TABLE webhook_tokens ADD CONSTRAINT webhook_tokens_owner_212 CHECK (owner_key = COALESCE('member:' || member_id, 'operator'));
  END IF;
  SELECT conname INTO pk FROM pg_constraint WHERE conrelid = 'webhook_tokens'::regclass AND contype = 'p';
  IF pk IS DISTINCT FROM 'webhook_tokens_person_pkey' THEN
    IF pk IS NOT NULL THEN
      EXECUTE format('ALTER TABLE webhook_tokens DROP CONSTRAINT %I', pk);
    END IF;
    ALTER TABLE webhook_tokens ADD CONSTRAINT webhook_tokens_person_pkey PRIMARY KEY (integration, owner_key);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS webhook_tokens_member_idx ON webhook_tokens (member_id) WHERE member_id IS NOT NULL;
