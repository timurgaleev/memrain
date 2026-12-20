-- 248_telegram_digest_actions.sql — act on the morning digest from Telegram.
--
-- digest_deliveries.message_id: the Telegram message a sent digest became,
-- so a button press or a reply to it is matched to that digest in that chat.
-- digest_deliveries.loop_ids: the open loops the digest listed with a
-- number, in that order (item 1 first). A button or a reply acts only on a
-- loop the digest shown in that chat listed; the loop's own source, scope and
-- state are checked again when it is acted on.
--
-- telegram_updates.undo_loops: the loops one message closed (a reply such as
-- "I don't need to answer these"), so its Undo button reopens exactly them;
-- undo_chat: the chat that message came from, the only chat its Undo works in.
--
-- Loops closed from Telegram carry closed_by `owner_not_needed` (dropped) or
-- `owner_done` (done); closed_by is free text, so no constraint changes.
--
-- Changes: four nullable or defaulted columns and one partial index. No
-- existing row changes.

ALTER TABLE digest_deliveries ADD COLUMN IF NOT EXISTS message_id BIGINT;
ALTER TABLE digest_deliveries ADD COLUMN IF NOT EXISTS loop_ids BIGINT[] NOT NULL DEFAULT '{}';
-- A reply or a button names the chat and the message; nothing else looks a delivery up that way.
CREATE INDEX IF NOT EXISTS digest_deliveries_message_idx ON digest_deliveries (chat_id, message_id) WHERE message_id IS NOT NULL;

ALTER TABLE telegram_updates ADD COLUMN IF NOT EXISTS undo_loops BIGINT[];
ALTER TABLE telegram_updates ADD COLUMN IF NOT EXISTS undo_chat BIGINT;
