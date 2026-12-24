-- 254_file_facts_opt_in.sql — reading documents for facts starts only when someone turns it on.
--
-- Until now an account whose pages are files (its source is of kind `drive`:
-- Google Drive, OneDrive, SharePoint) never had facts read, even with
-- connector_accounts.facts_extraction true from before the switch refused it.
-- The connector-facts phase now reads such an account's documents, so a
-- switch left on would start paid reading nobody asked for. It is turned off
-- here; the daily cap stays as it was and applies again once the owner turns
-- the account on.
--
-- Changes: facts_extraction on the accounts of a `drive` source, and on those
-- that bring in nothing but files into a source of another kind, so changing
-- that kind later starts nothing either. Mail, chat, meeting and calendar accounts, and every fact already stored, stay as they are.

UPDATE connector_accounts a
   SET facts_extraction = FALSE, updated_at = now()
  FROM sources s
 WHERE s.id = a.source_id AND a.facts_extraction
   AND (s.kind = 'drive' OR (a.services <> '{}' AND a.services <@ ARRAY['drive', 'onedrive', 'sharepoint']::text[]));
