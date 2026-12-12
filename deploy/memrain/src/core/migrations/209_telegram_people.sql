-- 209_telegram_people.sql — each person links their own Telegram chat.
--
-- The bot stays one per brain, but a chat now belongs to a person:
-- telegram_chats.member_id names the member that linked it, NULL the owner.
-- A chat is linked with a one-time code the person gets from /app (or the
-- owner from /admin) and sends to the bot as `/start <code>`; the chat is
-- then `unconfirmed` until that person confirms it in Memrain with the check
-- number the bot sent to the chat, and nothing is answered, saved or notified
-- before that (core/telegram/link.ts). Only the number's SHA-256 is kept
-- (check_hash); five wrong tries remove the chat. An unconfirmed chat linked
-- by a code expires at confirm_expires_at. link_id names one linking of a
-- chat: a queued message carries it, so a chat unlinked and linked again by
-- someone else meanwhile never gets the old message answered or saved.
--
-- Chats approved before this migration were all answered as the owner,
-- whoever held them. They become the owner's unconfirmed chats, with no
-- expiry and no check number: the owner confirms (or removes) each one once
-- in /admin. Their threads stay where they are. Pending /start requests are dropped; the
-- approval flow they belonged to is gone.
--
-- telegram_link_codes keeps the SHA-256 of each code only, never the code. A
-- code is single-use and short-lived; a used one stays until it is purged, so
-- the per-person hourly limit can count it.

DELETE FROM telegram_chats WHERE state = 'pending';

DO $$
DECLARE c RECORD;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'telegram_chats'::regclass AND contype = 'c'
              AND conname NOT IN ('telegram_chats_state_209', 'telegram_chats_approved_209', 'telegram_chats_confirm_209', 'telegram_chats_check_hash_209')
              -- 205's label length check stays.
              AND pg_get_constraintdef(oid) NOT LIKE '%label%'
  LOOP
    EXECUTE format('ALTER TABLE telegram_chats DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE telegram_chats ADD COLUMN IF NOT EXISTS member_id TEXT NULL REFERENCES members(id);
ALTER TABLE telegram_chats ADD COLUMN IF NOT EXISTS confirm_expires_at TIMESTAMPTZ;
ALTER TABLE telegram_chats ADD COLUMN IF NOT EXISTS link_id TEXT;
ALTER TABLE telegram_chats ADD COLUMN IF NOT EXISTS check_hash TEXT;
ALTER TABLE telegram_chats ADD COLUMN IF NOT EXISTS check_failures INTEGER NOT NULL DEFAULT 0;
UPDATE telegram_chats SET state = 'unconfirmed', approved_at = NULL, confirm_expires_at = NULL WHERE state = 'approved' AND member_id IS NULL;
UPDATE telegram_chats SET link_id = md5(random()::text || clock_timestamp()::text || chat_id::text) WHERE link_id IS NULL;
ALTER TABLE telegram_chats ALTER COLUMN link_id SET NOT NULL;
ALTER TABLE telegram_chats DROP COLUMN IF EXISTS expires_at;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'telegram_chats_state_209') THEN
    ALTER TABLE telegram_chats ADD CONSTRAINT telegram_chats_state_209 CHECK (state IN ('unconfirmed', 'approved'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'telegram_chats_approved_209') THEN
    ALTER TABLE telegram_chats ADD CONSTRAINT telegram_chats_approved_209 CHECK ((state = 'approved') = (approved_at IS NOT NULL));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'telegram_chats_confirm_209') THEN
    ALTER TABLE telegram_chats ADD CONSTRAINT telegram_chats_confirm_209 CHECK (state = 'unconfirmed' OR confirm_expires_at IS NULL);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'telegram_chats_check_hash_209') THEN
    ALTER TABLE telegram_chats ADD CONSTRAINT telegram_chats_check_hash_209 CHECK (check_hash IS NULL OR check_hash ~ '^[0-9a-f]{64}$');
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS telegram_chats_member_idx ON telegram_chats (member_id) WHERE member_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS telegram_chats_link_idx ON telegram_chats (link_id);

CREATE TABLE IF NOT EXISTS telegram_link_codes (
  code_hash  TEXT PRIMARY KEY CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  member_id  TEXT NULL REFERENCES members(id),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS telegram_link_codes_person_idx ON telegram_link_codes (member_id, created_at);
