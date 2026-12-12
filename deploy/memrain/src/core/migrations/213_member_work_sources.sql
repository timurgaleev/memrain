-- 213_member_work_sources.sql — a member's Teams, meetings and GitHub, and the
-- owner's Microsoft admin consent.
--
-- A member now connects Teams chats and Teams meeting transcripts of her own
-- (and later GitHub), each into a source of that kind she holds, like her
-- mail: member_sources admits the kinds chat, meeting and github. Such a
-- source is read by its holder only (core/read-shared.ts), and the owner only
-- with access.owner_reads_members; no group share opens a meeting source.
--
-- The owner approves the Microsoft app for the organization once, from
-- /admin, through Microsoft's admin consent endpoint. That round trip carries
-- a state like a connect but names no source: connector_oauth_states.purpose
-- tells the two apart ('connect' for every row so far), an admin consent is
-- bound to an admin session only, and a connect still always names a source.

ALTER TABLE member_sources DROP CONSTRAINT IF EXISTS member_sources_kind_check;
ALTER TABLE member_sources ADD CONSTRAINT member_sources_kind_check
  CHECK (kind IN ('mailbox', 'calendar', 'drive', 'chat', 'meeting', 'github'));

ALTER TABLE connector_oauth_states ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT 'connect';
ALTER TABLE connector_oauth_states ALTER COLUMN source_id DROP NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'connector_oauth_states_purpose_213') THEN
    ALTER TABLE connector_oauth_states ADD CONSTRAINT connector_oauth_states_purpose_213
      CHECK ((purpose = 'connect' AND source_id IS NOT NULL)
          OR (purpose = 'admin_consent' AND source_id IS NULL AND account_id IS NULL
              AND admin_session_hash IS NOT NULL AND member_session_hash IS NULL));
  END IF;
END $$;
