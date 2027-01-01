-- 289_request_log_callers.sql: where a logged call came from (http/request-caller.ts).
--
-- Written only while MEMRAIN_REQUEST_LOG_CALLERS is on; every row from before, and every row written while it is off,
-- keeps the four columns empty. Nullable and without a default, so no stored row is read or rewritten.
--
--   client_address       the address, or NULL when the server could not be certain of it
--   client_address_kind  public, tailscale, private, this_computer or unknown; NULL when nothing was collected
--   client_app           what the app calls itself (User-Agent), where anybody can write anything
--   member_id            whose credential made the call. Several people sign in through one app, and the log names the
--                        app, so this is what keeps one person's addresses apart from another's. No foreign key: a log
--                        row must never fail or wait for a member row; the erasure of a member empties all four.
--
-- No index: building one reads the whole log under the table's lock. An app's calls are found by idx_mcp_log_agent_time.

ALTER TABLE mcp_request_log
  ADD COLUMN IF NOT EXISTS client_address      TEXT,
  ADD COLUMN IF NOT EXISTS client_address_kind TEXT,
  ADD COLUMN IF NOT EXISTS client_app          TEXT,
  ADD COLUMN IF NOT EXISTS member_id           TEXT;
