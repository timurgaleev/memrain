-- 217_settings_boot.sql — safe boot after failed restarts.
--
-- One row (core/settings-boot.ts). `serve` counts each boot here BEFORE the
-- stored settings are applied, and marks the boot good once the process is
-- up, every background loop has ticked once and /health has stayed ok for
-- 60 s. The good mark stores the settings revision the process booted with
-- and the stored rows it applied (known_good_snapshot, [{key, value}]) and
-- resets the count.
--
-- attempts counts boots since the last good one at the current settings
-- revision; a new revision starts again at 1, and a clean stop (SIGTERM)
-- before the good mark takes its boot back out. At 3 (two failed boots), the
-- boot applies known_good_snapshot instead of the stored rows, and
-- safe_hold_revision keeps it doing so until a setting changes.
--
-- last_boot_id names the current boot: a write from an older process (a late
-- good mark, a clean stop) only lands while its boot is still the current one.
--
-- The CLI and MEMRAIN_NO_DB_CONFIG=1 boots never touch this row. Nothing here
-- writes settings data.

CREATE TABLE IF NOT EXISTS settings_boot (
  id                  SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  attempts            INTEGER NOT NULL DEFAULT 0,
  last_boot_at        TIMESTAMPTZ,
  last_boot_id        TEXT,
  last_boot_revision  BIGINT,
  known_good_at       TIMESTAMPTZ,
  known_good_revision BIGINT,
  known_good_snapshot JSONB,
  safe_hold_revision  BIGINT
);
INSERT INTO settings_boot (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
