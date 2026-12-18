-- 228_fact_relink_receipts.down.sql — undo migration 228.
--
--   bun run src/cli.ts apply-migrations --down 228 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 228_fact_relink_receipts.down.sql
--
-- Drops the relink receipts. It refuses while a relink is applied: the
-- receipt is the only record of where its facts were, and the undo needs it.
-- Undo such relinks first (memrain facts relink --undo <id>). It also refuses,
-- and changes nothing, unless 228 is the latest migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 228 THEN
    RAISE EXCEPTION '228 down: migration 228 is not the latest applied migration';
  END IF;
  IF to_regclass('fact_relink_receipts') IS NOT NULL
     AND EXISTS (SELECT 1 FROM fact_relink_receipts WHERE state = 'applied') THEN
    RAISE EXCEPTION '228 down: an applied facts relink would lose its undo record; run memrain facts relink --undo <id> first';
  END IF;
END
$down$;

DROP TABLE IF EXISTS fact_relink_receipts;

DELETE FROM migrations WHERE id = 228;
