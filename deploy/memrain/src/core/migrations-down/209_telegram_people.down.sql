-- 209_telegram_people.down.sql — undo migration 209.
--
--   bun run src/cli.ts apply-migrations --down 209 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 209_telegram_people.down.sql
--
-- Drops the link codes, every member's chat, and every chat linked after 209
-- and not confirmed: the code before 209 answers any approved chat as the
-- owner. The owner's own chats go back to approved, the legacy ones 209 held
-- for re-confirmation included, so the owner's live chat keeps working. Roll
-- the code back first. It refuses unless 209 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 209 THEN
    RAISE EXCEPTION '209 down: migration 209 is not the latest applied migration';
  END IF;
END
$down$;

DROP TABLE IF EXISTS telegram_link_codes;
DELETE FROM telegram_chats WHERE member_id IS NOT NULL OR (state = 'unconfirmed' AND check_hash IS NOT NULL);
UPDATE telegram_chats SET state = 'approved', approved_at = COALESCE(approved_at, requested_at), confirm_expires_at = NULL WHERE state = 'unconfirmed';
DROP INDEX IF EXISTS telegram_chats_member_idx;
ALTER TABLE telegram_chats DROP CONSTRAINT IF EXISTS telegram_chats_state_209;
ALTER TABLE telegram_chats DROP CONSTRAINT IF EXISTS telegram_chats_approved_209;
ALTER TABLE telegram_chats DROP CONSTRAINT IF EXISTS telegram_chats_confirm_209;
ALTER TABLE telegram_chats DROP CONSTRAINT IF EXISTS telegram_chats_check_hash_209;
DROP INDEX IF EXISTS telegram_chats_link_idx;
ALTER TABLE telegram_chats DROP COLUMN IF EXISTS link_id;
ALTER TABLE telegram_chats DROP COLUMN IF EXISTS check_hash;
ALTER TABLE telegram_chats DROP COLUMN IF EXISTS check_failures;
ALTER TABLE telegram_chats DROP COLUMN IF EXISTS member_id;
ALTER TABLE telegram_chats DROP COLUMN IF EXISTS confirm_expires_at;
ALTER TABLE telegram_chats ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE telegram_chats ADD CONSTRAINT telegram_chats_state_check CHECK (state IN ('pending', 'approved'));
ALTER TABLE telegram_chats ADD CONSTRAINT telegram_chats_check CHECK ((state = 'pending') = (expires_at IS NOT NULL));
ALTER TABLE telegram_chats ADD CONSTRAINT telegram_chats_check1 CHECK ((state = 'approved') = (approved_at IS NOT NULL));
DELETE FROM migrations WHERE id = 209;
