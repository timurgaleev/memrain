-- 292_tool_list.down.sql: undo migration 292.
-- Every app is shown the standard list again. Nothing else is lost: the column never decided what an app may call.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 292 THEN
    RAISE EXCEPTION '292 down: migration 292 is not the latest applied migration';
  END IF;
END
$down$;

ALTER TABLE access_tokens DROP COLUMN IF EXISTS tool_list;
ALTER TABLE oauth_clients DROP COLUMN IF EXISTS tool_list;

DELETE FROM migrations WHERE id = 292;
