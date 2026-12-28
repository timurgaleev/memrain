-- 260_connector_source_url.sql — the provider's own link to a synced item.
--
-- connector_items.source_url: the link a listing gave for the item (an Outlook
-- message, a Fireflies transcript, a Slack message). Null, not looked up yet;
-- the empty string, looked up and there is none. It lives here and not on the
-- page: a link that is found later writes no page version, and nothing that
-- reads pages (search text, embeddings, prompts) ever holds it. Who may be
-- given it is decided when a page is read (src/core/connectors/source-link.ts).
--
-- The index is what a sync asks for the items whose link is still missing.
--
-- Changes: one nullable column and one partial index. No existing row's data
-- changes, and a release that does not know the column keeps writing rows.

ALTER TABLE connector_items ADD COLUMN IF NOT EXISTS source_url TEXT;
CREATE INDEX IF NOT EXISTS connector_items_no_source_url_idx ON connector_items (account_id) WHERE source_url IS NULL;
