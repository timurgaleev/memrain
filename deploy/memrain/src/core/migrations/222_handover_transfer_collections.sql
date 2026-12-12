-- 222_handover_transfer_collections.sql — a transfer no longer needs a group.
--
-- Before 0.55 a transfer handed the leaver's personal source to the recipient
-- through a group it created (`group_id`, `mh-…`). Since 221 there are no
-- group shares: the handover row itself makes the recipient the source's one
-- holder (218 memrain_source_holders) and the source sits in the recipient's
-- personal collection (core/member-handover.ts). `group_id` stays for the
-- transfers made before, and is NULL for every new one.
--
-- Only the CHECK that required `group_id` for a transfer changes; no row, no
-- read and no access revision. Unnamed CHECKs get generated names, so the old
-- one is found by its definition.

DO $relax$
DECLARE
  c TEXT;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'member_handovers'::regclass AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%group_id IS NOT NULL%'
  LOOP
    EXECUTE format('ALTER TABLE member_handovers DROP CONSTRAINT %I', c);
  END LOOP;
END
$relax$;

ALTER TABLE member_handovers ADD CONSTRAINT member_handovers_transfer_complete
  CHECK (policy <> 'transfer' OR (personal_source_id IS NOT NULL AND applied_digest IS NOT NULL));
