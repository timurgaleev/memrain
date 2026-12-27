-- 258_connector_deletion_proof.down.sql — drops the three columns. An item a
-- person kept reads as live again first, as keeping it left it before 258:
-- without the column it would wait for a confirmation again, and confirming it
-- would delete the page. Every other waiting deletion waits for the owner, as
-- before.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 258 THEN
    RAISE EXCEPTION '258 down: migration 258 is not the latest applied migration';
  END IF;
END
$down$;

UPDATE connector_items SET held_reason = NULL, held_until = NULL, deleted_upstream_at = NULL
 WHERE held_reason = 'mass_delete' AND proof_state = 'kept';

ALTER TABLE connector_items DROP COLUMN IF EXISTS proof_tries;
ALTER TABLE connector_items DROP COLUMN IF EXISTS proof_state;
ALTER TABLE connector_items DROP COLUMN IF EXISTS deletion_evidence;

DELETE FROM migrations WHERE id = 258;
