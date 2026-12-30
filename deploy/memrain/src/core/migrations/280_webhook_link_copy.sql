-- 280_webhook_link_copy.sql — the VoiceNotes link in use can be shown again.
--
-- webhook_tokens held only the SHA-256 of a link's token, so a person could not
-- see the link they use and could only replace it. The three columns hold a
-- copy of the token sealed with the connector key (AES-256-GCM,
-- core/connectors/vault.ts), as telegram_bot keeps its token. Requests are
-- still checked against the hash alone.
--
-- Changes: three nullable columns, all set or all null. Existing links have no
-- copy; one is written when the next recording arrives through the link.

ALTER TABLE webhook_tokens ADD COLUMN IF NOT EXISTS token_kek_id TEXT NULL;
ALTER TABLE webhook_tokens ADD COLUMN IF NOT EXISTS token_nonce TEXT NULL;
ALTER TABLE webhook_tokens ADD COLUMN IF NOT EXISTS token_ciphertext TEXT NULL;
ALTER TABLE webhook_tokens DROP CONSTRAINT IF EXISTS webhook_tokens_copy_280;
ALTER TABLE webhook_tokens ADD CONSTRAINT webhook_tokens_copy_280 CHECK (num_nulls(token_kek_id, token_nonce, token_ciphertext) IN (0, 3));
