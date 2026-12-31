-- 284_capture_order.sql: which of two captures of one page was sent later is
-- kept with the page's versions.
--
-- Until now nothing kept it: whichever capture ran last stayed on the page. A
-- finished job can be removed or pruned and a write receipt goes after seven
-- days, so neither can tell the order later; the versions stay with the page.
-- A capture that found its text already there leaves its place on that version
-- too, without counting as the one that wrote it.
--
-- Changes, all empty on the versions there are:
--   page_versions.capture_accepted_at   when the last capture that left this version on the page was accepted
--   page_versions.capture_id            its job's id, which settles two accepted at the same instant
--   page_versions.capture_wrote         a capture made this version; false when captures only found their text there
-- A version belongs to its page: a rename moves it, a deletion keeps it, a purge removes it.

ALTER TABLE page_versions ADD COLUMN IF NOT EXISTS capture_accepted_at TIMESTAMPTZ NULL;
ALTER TABLE page_versions ADD COLUMN IF NOT EXISTS capture_id TEXT NULL;
ALTER TABLE page_versions ADD COLUMN IF NOT EXISTS capture_wrote BOOLEAN NULL;
