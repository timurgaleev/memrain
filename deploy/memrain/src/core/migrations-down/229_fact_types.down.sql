-- 229_fact_types.down.sql — undo migration 229.
--
--   bun run src/cli.ts apply-migrations --down 229 --yes
--   psql "$URL" -v ON_ERROR_STOP=1 -1 -f 229_fact_types.down.sql
--
-- Drops the facts keyword index and narrows the slot_dimension check back to
-- location/employer/role. It refuses while a live or forgotten row carries a
-- typed slot (team, manager, …): narrowing would fail on it, and clearing it
-- would lose the slot. Turn MEMRAIN_FACT_TYPES off and clear those slots
-- first. It also refuses, and changes nothing, unless 229 is the latest
-- migration.

SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));

DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 229 THEN
    RAISE EXCEPTION '229 down: migration 229 is not the latest applied migration';
  END IF;
  IF EXISTS (SELECT 1 FROM entity_facts WHERE slot_dimension IS NOT NULL AND slot_dimension NOT IN ('location', 'employer', 'role')) THEN
    RAISE EXCEPTION '229 down: entity_facts rows carry typed slots; turn MEMRAIN_FACT_TYPES off and clear those slots first';
  END IF;
END
$down$;

DROP INDEX IF EXISTS idx_entity_facts_terms;
ALTER TABLE entity_facts DROP CONSTRAINT IF EXISTS entity_facts_slot_dimension_check;
ALTER TABLE entity_facts ADD CONSTRAINT entity_facts_slot_dimension_check
  CHECK (slot_dimension IS NULL OR slot_dimension IN ('location', 'employer', 'role'));

DELETE FROM migrations WHERE id = 229;
