-- 291_agent_ledger_corrections.sql: the ledger of outside actions can be retried, corrected and confirmed honestly.
--
-- request_hash        what the call behind request_id said, as a hash: the same id with another content is refused
-- settle_hash         the same for the call that settled a hold or a proposed action, so a lost answer can be asked again
-- minutes_confirmed   the owner repeated the number of minutes; confirming an amount no longer confirms them in passing
-- supersedes          the action this one corrects: the older one stays on file and counts nothing
-- status 'reversed'   it was done and undone in full (a refund): it stays on file and counts nothing
--
-- Actions there are today keep their totals: minutes of an action the owner confirmed stay confirmed, no action is
-- superseded or reversed, and a request id from before has no hash and replays as it did.

ALTER TABLE agent_actions ADD COLUMN IF NOT EXISTS request_hash TEXT NULL CHECK (request_hash IS NULL OR request_hash ~ '^[0-9a-f]{64}$');
ALTER TABLE agent_actions ADD COLUMN IF NOT EXISTS settle_hash TEXT NULL CHECK (settle_hash IS NULL OR settle_hash ~ '^[0-9a-f]{64}$');
ALTER TABLE agent_actions ADD COLUMN IF NOT EXISTS supersedes TEXT NULL REFERENCES agent_actions(action_id) ON DELETE SET NULL;

-- Only together with the column: later on a confirmed amount beside unconfirmed minutes is what the owner said, and a
-- second run must not change it. The actions where a step back found that are in the list it left.
DO $up$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'agent_actions' AND column_name = 'minutes_confirmed') THEN
    ALTER TABLE agent_actions ADD COLUMN minutes_confirmed BOOLEAN NOT NULL DEFAULT false;
    UPDATE agent_actions SET minutes_confirmed = true
     WHERE claim_basis = 'confirmed' AND minutes_saved IS NOT NULL
       AND action_id NOT IN (SELECT unnest(string_to_array(value, ',')) FROM config WHERE key = 'agent_ledger.minutes_unconfirmed');
    DELETE FROM config WHERE key = 'agent_ledger.minutes_unconfirmed';
  END IF;
END
$up$;

ALTER TABLE agent_actions DROP CONSTRAINT IF EXISTS agent_actions_status_check;
ALTER TABLE agent_actions ADD CONSTRAINT agent_actions_status_check CHECK (status IN ('reserved', 'proposed', 'done', 'failed', 'cancelled', 'reversed'));

-- One correction per action; also what the totals look up.
CREATE UNIQUE INDEX IF NOT EXISTS agent_actions_supersedes_idx ON agent_actions (supersedes) WHERE supersedes IS NOT NULL;
