-- 227_loops_reply_check.sql — a model's verdict on whether a reply is really
-- owed (core/loops/reply-judge.ts, the `loops_reply_judge` daemon).
--
-- The deterministic detector opens an `unanswered_inbound` loop for every
-- thread someone else wrote last, receipts and shipping notices included.
-- With MEMRAIN_LOOPS_REPLY_JUDGE=1 a cheap model judges each such open loop
-- once and its verdict is kept on the row:
--
--   reply_check         'needed' or 'not_needed'. A loop judged not needed is
--                       closed (status 'dropped', closed_by
--                       'not_reply_needed'); one judged needed stays open.
--   reply_check_key     the judge version and the loop's last activity when it
--                       was judged. A loop whose key still matches is never
--                       judged again; a newer message moves last_activity_at,
--                       so the loop is judged again.
--   reply_check_reason  the model's short reason, for the owner.
--   reply_checked_at    when the verdict was written.
--
-- No row is rewritten: every existing loop starts with no verdict, so the
-- first run after the switch judges the loops open now.

ALTER TABLE open_loops ADD COLUMN IF NOT EXISTS reply_check TEXT
  CHECK (reply_check IS NULL OR reply_check IN ('needed', 'not_needed'));
ALTER TABLE open_loops ADD COLUMN IF NOT EXISTS reply_check_key TEXT
  CHECK (reply_check_key IS NULL OR length(reply_check_key) BETWEEN 1 AND 80);
ALTER TABLE open_loops ADD COLUMN IF NOT EXISTS reply_check_reason TEXT
  CHECK (reply_check_reason IS NULL OR length(reply_check_reason) <= 200);
ALTER TABLE open_loops ADD COLUMN IF NOT EXISTS reply_checked_at TIMESTAMPTZ;
