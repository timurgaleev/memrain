-- 216_settings_audit.sql — audited, conditional settings writes.
--
-- Every settings write (the admin Settings page, `memrain config set|unset`,
-- `search tune --apply`) goes through core/settings-write.ts, which:
--   - bumps runtime_config_revision once per batch, inside the write's
--     transaction; the row lock on it serializes writers, and the new number
--     is stamped on each row the batch writes (runtime_config.revision);
--   - writes a row only when the revision the writer saw is still current
--     (create, update and unset alike), so a stale admin gets a conflict
--     instead of overwriting;
--   - records each change in settings_audit, with credential-looking values
--     redacted before they reach the table.
-- Rows written before this migration keep revision 0.
--
-- The CHECKs also reserve via 'boot' and 'import-env' and the restart and
-- safe-boot actions for the restart and env-import writers that come later.
-- The cycle's purge phase keeps 180 days plus the newest 200 rows.

ALTER TABLE runtime_config ADD COLUMN IF NOT EXISTS revision BIGINT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS runtime_config_revision (
  id       SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  revision BIGINT NOT NULL DEFAULT 0
);
INSERT INTO runtime_config_revision (id, revision) VALUES (1, 0) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS settings_audit (
  id           BIGSERIAL PRIMARY KEY,
  at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor        TEXT NOT NULL,
  via          TEXT NOT NULL CHECK (via IN ('admin', 'cli', 'import-env', 'boot')),
  action       TEXT NOT NULL CHECK (action IN ('set', 'unset', 'restart_requested', 'restart_completed', 'boot_safe_mode')),
  key          TEXT,
  old_redacted TEXT,
  new_redacted TEXT,
  apply        TEXT CHECK (apply IN ('live', 'restart')),
  revision     BIGINT,
  request_id   TEXT
);
CREATE INDEX IF NOT EXISTS settings_audit_at_idx ON settings_audit (at DESC);
CREATE INDEX IF NOT EXISTS settings_audit_key_idx ON settings_audit (key, id DESC);
