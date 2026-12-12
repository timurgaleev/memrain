-- 222_handover_transfer_collections.down.sql — undo migration 222.
--
--   bun run src/cli.ts apply-migrations --down 222 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 222_handover_transfer_collections.down.sql
--
-- Puts back the CHECK that a transfer names its group. It refuses while a
-- transfer made since 222 has none (undo or erase those first), and unless 222
-- is the latest migration. No row changes.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 222 THEN
    RAISE EXCEPTION '222 down: migration 222 is not the latest applied migration';
  END IF;
  IF EXISTS (SELECT 1 FROM member_handovers WHERE policy = 'transfer' AND group_id IS NULL) THEN
    RAISE EXCEPTION '222 down: % transfer(s) made since 222 name no group; the release before cannot read them',
      (SELECT count(*) FROM member_handovers WHERE policy = 'transfer' AND group_id IS NULL);
  END IF;
END
$down$;

ALTER TABLE member_handovers DROP CONSTRAINT IF EXISTS member_handovers_transfer_complete;
ALTER TABLE member_handovers ADD CHECK (policy <> 'transfer' OR (personal_source_id IS NOT NULL AND group_id IS NOT NULL AND applied_digest IS NOT NULL));

DELETE FROM migrations WHERE id = 222;
