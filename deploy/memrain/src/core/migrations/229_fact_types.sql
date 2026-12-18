-- 229_fact_types.sql — typed fact slots and the facts keyword index.
--
-- 1. The slot_dimension check (182) widens from location/employer/role to the
--    typed vocabulary (core/fact-slots.ts FACT_TYPE_DIMENSIONS): team, manager,
--    compensation, status, plan, valuation, budget, lead and vendor, the last
--    two optionally scoped (`lead:ops`, `vendor:cloud`). Nothing writes a
--    typed slot until MEMRAIN_FACT_TYPES=1; no stored row changes here.
-- 2. A GIN index over the fact text plus the words of its entity key and the
--    first word of the key's last segment (`people/ora-lee` adds `ora`), the
--    terms the query facts block matches when typed facts are on
--    (core/facts-query-match.ts FACT_TERMS_SQL). Plain CREATE INDEX: migrations
--    apply in one transaction per file.

-- The index is built first, under a SHARE lock that still lets readers in; the
-- check swap after it holds ACCESS EXCLUSIVE only for its own scan.
CREATE INDEX IF NOT EXISTS idx_entity_facts_terms ON entity_facts USING gin ((
  to_tsvector('simple'::regconfig, fact || ' ' || replace(COALESCE(entity_slug, ''), '-', ' '))
  || to_tsvector('simple'::regconfig, COALESCE(substring(entity_slug from '/([^/-]+)(?:-[^/]*)?$'), ''))
));

ALTER TABLE entity_facts DROP CONSTRAINT IF EXISTS entity_facts_slot_dimension_check;
ALTER TABLE entity_facts ADD CONSTRAINT entity_facts_slot_dimension_check CHECK (
  slot_dimension IS NULL
  OR slot_dimension IN ('location', 'employer', 'role', 'team', 'manager', 'compensation', 'status', 'plan', 'valuation', 'budget', 'lead', 'vendor')
  OR slot_dimension ~ '^(lead|vendor):[a-z0-9][a-z0-9_]{0,31}$'
);
