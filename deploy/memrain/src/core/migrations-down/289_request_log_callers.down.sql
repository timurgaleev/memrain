-- 289_request_log_callers.down.sql: undo migration 289. The addresses and app
-- names kept with the call log are gone; the log itself stays.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 289 THEN
    RAISE EXCEPTION '289 down: migration 289 is not the latest applied migration';
  END IF;
END
$down$;

ALTER TABLE mcp_request_log
  DROP COLUMN IF EXISTS client_address,
  DROP COLUMN IF EXISTS client_address_kind,
  DROP COLUMN IF EXISTS client_app,
  DROP COLUMN IF EXISTS member_id;

DELETE FROM migrations WHERE id = 289;
