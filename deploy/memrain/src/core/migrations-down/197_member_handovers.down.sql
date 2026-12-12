-- 197_member_handovers.down.sql — undo migration 197.
--
--   bun run src/cli.ts apply-migrations --down 197 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 197_member_handovers.down.sql
--
-- Drops the offboarding records. It refuses while a transfer is applied: the
-- row is the only record of whose source the recipient's group reads, and
-- the undo needs it. Undo such transfers first (memrain member offboard <id>
-- --undo). It also refuses, and changes nothing, unless 197 is the latest
-- migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 197 THEN
    RAISE EXCEPTION '197 down: migration 197 is not the latest applied migration';
  END IF;
  IF to_regclass('member_handovers') IS NOT NULL
     AND EXISTS (SELECT 1 FROM member_handovers WHERE policy = 'transfer' AND state = 'applied') THEN
    RAISE EXCEPTION '197 down: an applied transfer is still recorded; undo it first';
  END IF;
END
$down$;

DROP TABLE IF EXISTS member_handovers;

DELETE FROM migrations WHERE id = 197;
