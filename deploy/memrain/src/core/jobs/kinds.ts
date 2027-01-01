/**
 * Kind names for the job handlers memrain ships. They live apart from the
 * handler modules so the submit-side check in handlers.ts can name them
 * without importing each handler's dependencies.
 */
export const CHRONICLE_EXTRACT_JOB_KIND = "chronicle_extract";
export const INGEST_CAPTURE_JOB_KIND = "ingest_capture";
/** A session log pushed to POST /ingest, written as conversation pages. */
export const TRANSCRIPTS_INGEST_JOB_KIND = "transcripts_ingest";
export const REMEDIATION_JOB_KIND = "remediation";
export const PAGE_MIRROR_JOB_KIND = "page_mirror";
/**
 * The operator's agent loop. Deliberately NOT in BUILTIN_JOB_KINDS: it is
 * accepted only by a process that registered its handler, which serve does
 * only when MEMRAIN_AGENT_ENABLED=1, so a disabled install refuses the submit.
 */
export const SUBAGENT_JOB_KIND = "subagent";
/**
 * One sync run of one connector account. Not in BUILTIN_JOB_KINDS either: only
 * a process that registered the connector runtime accepts it, and connectors
 * are off unless MEMRAIN_CONNECTORS_ENABLED=1.
 */
export const CONNECTOR_SYNC_JOB_KIND = "connector_sync";
/**
 * One sync run of a folder source (folder-sync.ts), queued by the
 * `folder_sync` daemon or by a change the folder watcher saw. Accepted only by
 * a process that registered its handler (serve does).
 */
export const FOLDER_SYNC_JOB_KIND = "folder_sync";
/**
 * One VoiceNotes webhook event written as its recording's page
 * (core/webhooks/voicenotes-job.ts). Accepted only by a process that
 * registered its handler (serve does).
 */
export const VOICENOTES_WEBHOOK_JOB_KIND = "webhook_voicenotes";
/**
 * One Telegram message from an approved chat, answered by the owner's chat
 * engine (core/telegram/job.ts). Accepted only by a process that registered
 * its handler (serve does).
 */
export const TELEGRAM_UPDATE_JOB_KIND = "telegram_update";
/**
 * The read of the configured code roots (core/code-sweep-job.ts), queued at
 * each start. One row, its id the kind. Accepted only by a process that
 * registered its handler (serve does).
 */
export const CODE_SWEEP_JOB_KIND = "code_sweep";
