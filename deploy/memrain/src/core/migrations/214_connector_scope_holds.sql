-- 214_connector_scope_holds.sql — held deletions tagged with a scope change.
--
-- When the owner changes what a connector account reads (the Google Drive
-- folders it leaves out), the relist that follows holds the items it no
-- longer lists for the owner instead of deleting them. scope_revision tags
-- each such hold with the account's drive_scope_revision, so confirming that
-- change releases its holds and never another hold of the account. NULL on
-- every other row.

ALTER TABLE connector_items ADD COLUMN IF NOT EXISTS scope_revision INTEGER;
