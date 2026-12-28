-- 264_folder_file_attempts.sql — how often in a row the model could not read
-- a folder's image.
--
-- A failed image was sent again on every folder sync, and each try is paid.
-- The count makes the wait longer each time (src/core/folder-source.ts).
--
-- Changes: one column with a default. No row's meaning changes.

ALTER TABLE folder_files ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
