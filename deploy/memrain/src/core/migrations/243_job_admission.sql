-- 243_job_admission.sql — queue admission (core/jobs/admission.ts).
--
-- One partial index over waiting jobs by kind, so the three admission reads
-- stay cheap however much finished history the table holds: the lookup for an
-- identical waiting submit, the per-kind waiting count behind
-- MEMRAIN_JOB_QUOTA, and the waiting-TTL sweep.
--
-- Changes: one index. No row changes.

CREATE INDEX IF NOT EXISTS jobs_pending_kind_idx
  ON jobs (kind, next_attempt_at)
  WHERE status = 'pending';
