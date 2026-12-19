-- 244_llm_batch.sql — the Bedrock batch lane's ledger (core/llm/batch/lane.ts).
--
-- llm_batch_jobs: one row per batch job sent to Bedrock (CreateModelInvocationJob):
-- where its input and output sit in S3, the spend hold it took at the batch
-- rate, and what it settled at.
--
-- llm_batch_items: one row per model request that went into a batch, keyed by
-- the phase and a hash of the request. It never holds the request text; an
-- answered request keeps the answer until the phase replays it on a later run.
-- Rows older than 14 days are pruned at pickup.
--
-- Changes: two new tables. No existing row changes.

CREATE TABLE IF NOT EXISTS llm_batch_jobs (
  id               BIGSERIAL PRIMARY KEY,
  phase            TEXT NOT NULL CHECK (phase ~ '^[a-z0-9][a-z0-9_:.-]{0,99}$'),
  model            TEXT NOT NULL CHECK (char_length(model) BETWEEN 1 AND 300),
  client_token     TEXT NOT NULL UNIQUE CHECK (client_token ~ '^[a-zA-Z0-9]{1,64}$'),
  bucket           TEXT NOT NULL,
  input_key        TEXT NOT NULL,
  output_prefix    TEXT NOT NULL,
  records          INTEGER NOT NULL CHECK (records > 0),
  job_arn          TEXT NULL,
  status           TEXT NOT NULL DEFAULT 'submitting'
                   CHECK (status IN ('submitting', 'submitted', 'completed', 'failed', 'released')),
  provider_status  TEXT NULL,
  reservation_id   TEXT NULL,
  reserved_usd     NUMERIC(12, 6) NOT NULL DEFAULT 0 CHECK (reserved_usd >= 0),
  settled_usd      NUMERIC(12, 6) NULL CHECK (settled_usd IS NULL OR settled_usd >= 0),
  error            TEXT NULL CHECK (error IS NULL OR char_length(error) <= 1000),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  submitted_at     TIMESTAMPTZ NULL,
  ended_at         TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS llm_batch_jobs_open_idx
  ON llm_batch_jobs (phase, created_at) WHERE status IN ('submitting', 'submitted');

CREATE TABLE IF NOT EXISTS llm_batch_items (
  id            BIGSERIAL PRIMARY KEY,
  phase         TEXT NOT NULL CHECK (phase ~ '^[a-z0-9][a-z0-9_:.-]{0,99}$'),
  request_hash  TEXT NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  state         TEXT NOT NULL CHECK (state IN ('in_batch', 'succeeded', 'retry', 'sync')),
  batch_id      BIGINT NULL REFERENCES llm_batch_jobs(id) ON DELETE SET NULL,
  attempts      INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  record_id     TEXT NULL CHECK (record_id IS NULL OR record_id ~ '^R[0-9]{1,9}$'),
  result        JSONB NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (phase, request_hash)
);

CREATE INDEX IF NOT EXISTS llm_batch_items_batch_idx ON llm_batch_items (batch_id);
