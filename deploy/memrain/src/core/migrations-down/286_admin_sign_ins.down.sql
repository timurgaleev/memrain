-- 286_admin_sign_ins.down.sql: undo migration 286. Who is signed in to Admin
-- signs in once more; passkeys, recovery codes and setup links stay.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 286 THEN
    RAISE EXCEPTION '286 down: migration 286 is not the latest applied migration';
  END IF;
END
$down$;

DROP TRIGGER IF EXISTS memrain_admin_sign_ins_boot ON settings_boot;
DROP FUNCTION IF EXISTS memrain_admin_sign_ins_boot();
DROP TABLE IF EXISTS admin_sign_ins;

DELETE FROM migrations WHERE id = 286;
