-- 206_health_alert_indexes.sql — indexes for the health checks' job reads.
--
-- The health checks (core/notifications/health.ts) read recent job outcomes
-- on every reconcile: every 5 minutes, and on each admin read. These partial
-- indexes keep that to the last hour's failures and the VoiceNotes ingest
-- jobs instead of the whole job history. They are their own migration, run
-- before 207, so building them holds no lock on notifications. They build
-- inside the migration transaction, which blocks writes to jobs while they
-- run; jobs is kept short by retention (thousands of rows), so that is a
-- sub-second pause, and migrations here have no non-transactional path.
CREATE INDEX IF NOT EXISTS jobs_failed_finished_idx ON jobs (finished_at) WHERE status = 'failed';
CREATE INDEX IF NOT EXISTS jobs_voicenotes_finished_idx ON jobs (finished_at)
  WHERE kind = 'webhook_voicenotes' AND status IN ('succeeded', 'failed');
