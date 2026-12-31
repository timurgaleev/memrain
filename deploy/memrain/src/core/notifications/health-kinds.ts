/** The notification kinds health.ts reads. A file without imports: store.ts needs the list while health.ts still loads. */
export const HEALTH_KINDS = ["webhook_failing", "connector_stalled", "telegram_webhook_lost", "jobs_failing", "disk_low", "source_unread", "client_secret_ending", "folder_stopped"] as const;
export type HealthKind = (typeof HEALTH_KINDS)[number];
