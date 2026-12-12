-- 223_morning_digest.sql — the morning digest on Telegram (core/digest/).
--
-- Who wants it: a member opts in with `/digest on` in their own Telegram chat
-- (members.digest_opt_in, off by default); the owner gets it while the
-- feature is on and turns it off with `/digest off` in an owner chat
-- (telegram_bot.owner_digest, on by default, next to the owner's other
-- Telegram switch, `notify`). The choice belongs to the person, not to one of
-- their chats.
--
-- digest_deliveries: one row per person, Berlin day and chat. It is written
-- `sending` before the Telegram call and `sent` or `failed` after it, so a
-- recorded `sent` is never sent again, and only a `sending` row is settled.
-- A row left `sending` (a crash, or an answer of unknown outcome) may have
-- been delivered: a later run of the same day finds it, counts it in `unsure`
-- and calls again only while `unsure` stays below 2, so a digest reaches a
-- chat twice at most.
-- `recipient` is `operator` or `member:<id>`, the chat owner key of
-- core/chat/chat-access.ts. Rows older than 30 days are deleted by the digest
-- run of the same person.

ALTER TABLE members ADD COLUMN IF NOT EXISTS digest_opt_in BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE telegram_bot ADD COLUMN IF NOT EXISTS owner_digest BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE IF NOT EXISTS digest_deliveries (
  recipient  TEXT NOT NULL CHECK (recipient = 'operator' OR recipient ~ '^member:.+$'),
  day        DATE NOT NULL,
  chat_id    BIGINT NOT NULL,
  state      TEXT NOT NULL CHECK (state IN ('sending', 'sent', 'failed')),
  attempts   INTEGER NOT NULL DEFAULT 1 CHECK (attempts >= 1),
  unsure     INTEGER NOT NULL DEFAULT 0 CHECK (unsure >= 0),
  items      INTEGER NOT NULL DEFAULT 0 CHECK (items >= 0),
  error      TEXT CHECK (error IS NULL OR error ~ '^[a-z0-9_]{1,40}$'),
  sent_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (recipient, day, chat_id),
  CHECK ((state = 'sent') = (sent_at IS NOT NULL))
);
-- The admin's "last sent" line.
CREATE INDEX IF NOT EXISTS digest_deliveries_sent_idx ON digest_deliveries (sent_at) WHERE state = 'sent';
