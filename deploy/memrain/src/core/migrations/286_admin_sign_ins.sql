-- 286_admin_sign_ins.sql: a sign-in to Admin stays over a restart of the server.
--
-- Until now the server kept them in its memory, so every restart and every update signed the owner out. A row is one
-- browser that is signed in. It holds the SHA-256 of the cookie, which signs nobody in, and is deleted when the
-- sign-in ends; a removed passkey takes its rows along. The code that reads and writes them: core/admin-sign-ins.ts.
--
-- opened_with    what the server's secret was when the sign-in was made, as a hash: another secret ends it
-- boots          starts of the server since this table was last read. A release from before this table does not read
--                it, and "Sign out everywhere" there would leave these rows: more than one start ends them all
--
-- Empty after the update: who is signed in signs in once more. Nothing a release before this one does needs the table.

CREATE TABLE IF NOT EXISTS admin_sign_ins (
  id_hash      TEXT PRIMARY KEY CHECK (id_hash ~ '^[0-9a-f]{64}$'),
  kind         TEXT NOT NULL CHECK (kind IN ('bootstrap', 'magic', 'passkey')),
  passkey_id   TEXT REFERENCES admin_passkeys(id) ON DELETE CASCADE,
  opened_with  TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL,
  boots        INTEGER NOT NULL DEFAULT 0,
  CHECK ((kind = 'passkey') = (passkey_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS admin_sign_ins_passkey_idx ON admin_sign_ins (passkey_id) WHERE passkey_id IS NOT NULL;

CREATE OR REPLACE FUNCTION memrain_admin_sign_ins_boot() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE admin_sign_ins SET boots = boots + 1;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS memrain_admin_sign_ins_boot ON settings_boot;
CREATE TRIGGER memrain_admin_sign_ins_boot AFTER UPDATE OF last_boot_id ON settings_boot
  FOR EACH ROW WHEN (OLD.last_boot_id IS DISTINCT FROM NEW.last_boot_id) EXECUTE FUNCTION memrain_admin_sign_ins_boot();
