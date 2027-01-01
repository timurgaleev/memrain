import { nearest } from "./did-you-mean.ts";
import { canonicalKey, isRuntimeConfigKey, listRuntimeConfig } from "./runtime-config.ts";
import type { Engine } from "./engine/interface.ts";
import type { CheckVerdict } from "./doctor-categories.ts";
import { parsePrivateSenders, PRIVATE_SENDERS_ENV } from "./connectors/mail-tiers.ts";
import { parsePricingOverrides, PRICING_OVERRIDES_ENV } from "./pricing-overrides.ts";
import { parseJobQuota } from "./jobs/admission.ts";
import { parsePublishedFeeds, PUBLISHED_FEEDS_ENV } from "./published-works-config.ts";
import { parseDigestTime, validTimeZone } from "./digest/daemon.ts";
import { parseQuietHours } from "./jobs/quiet-hours.ts";
import { LOOPS_EXTRACT_DAYS_KEY, LOOPS_FRESH_DAYS_KEY, MAX_EXTRACT_DAYS, MAX_FRESH_DAYS } from "./loops/freshness.ts";
import { checkSmtpHost, checkSmtpUser, parseSmtpSecurity, smtpFromProblem } from "./email/config.ts";

export type ConfigValueType = "flag" | "int" | "string";

/** Kept in sync with CONFIGURATION.md by test_configuration_doc.py. */
export const CONFIG_KEY_TYPES: Readonly<Record<string, ConfigValueType>> = {
  MEMRAIN_ADMIN_BOOTSTRAP: "string",
  MEMRAIN_AGENT_ENABLED: "flag",
  MEMRAIN_AGENT_MAX_USD: "string",
  MEMRAIN_AGENT_TENANT_ENABLED: "flag",
  MEMRAIN_ALERT_CLIENT_SECRET_ENDING: "flag",
  MEMRAIN_ALERT_CONNECTOR_STALLED: "flag",
  MEMRAIN_ALERT_CONNECTOR_STALL_HOURS: "int",
  MEMRAIN_ALERT_CONNECTOR_STALL_HOURS_MAIL: "int",
  MEMRAIN_ALERT_DISK_CLEAR_PERCENT: "int",
  MEMRAIN_ALERT_DISK_LOW: "flag",
  MEMRAIN_ALERT_DISK_LOW_GB: "int",
  MEMRAIN_ALERT_DISK_LOW_PERCENT: "int",
  MEMRAIN_ALERT_DISK_PATH: "string",
  MEMRAIN_ALERT_FOLDER_STOPPED: "flag",
  MEMRAIN_ALERT_JOBS_FAILING: "flag",
  MEMRAIN_ALERT_JOBS_FAILING_CLEAR: "int",
  MEMRAIN_ALERT_JOBS_FAILING_COUNT: "int",
  MEMRAIN_ALERT_MIN_OPEN_MINUTES: "int",
  MEMRAIN_ALERT_SOURCE_UNREAD: "flag",
  MEMRAIN_ALERT_TELEGRAM_WEBHOOK: "flag",
  MEMRAIN_ALERT_WEBHOOK_FAILING: "flag",
  MEMRAIN_ALERT_WEBHOOK_FAILING_COUNT: "int",
  MEMRAIN_ALIAS_FANOUT: "flag",
  MEMRAIN_ALIAS_FANOUT_MAX: "int",
  MEMRAIN_ALIAS_HOP: "flag",
  MEMRAIN_ANOMALY_SIGMA: "string",
  MEMRAIN_ASSUME_PUBLIC: "flag",
  MEMRAIN_ATOMS_SINCE: "string",
  MEMRAIN_AUDIT_DIR: "string",
  MEMRAIN_AUTO_CHRONICLE: "flag",
  MEMRAIN_AUTO_THINK: "flag",
  MEMRAIN_AUTO_THINK_BUDGET_USD: "string",
  MEMRAIN_AUTO_THINK_COOLDOWN_HOURS: "int",
  MEMRAIN_AUTO_THINK_MAX: "int",
  MEMRAIN_AUTO_THINK_QUESTIONS: "string",
  MEMRAIN_BACKLINK_BOOST: "flag",
  MEMRAIN_BODY_TIMELINE: "flag",
  MEMRAIN_BOOT_CODE_SWEEP: "flag",
  MEMRAIN_BULK_MAX_RETRIES: "int",
  MEMRAIN_CHAT: "flag",
  MEMRAIN_CHAT_ANSWER_MAX_USD: "string",
  MEMRAIN_CHAT_ANSWER_MAX_USD_CAP: "string",
  MEMRAIN_CHAT_MODELS: "string",
  MEMRAIN_CHAT_RETENTION_DAYS: "int",
  MEMRAIN_CHAT_SHARE: "flag",
  MEMRAIN_CHAT_TIMEOUT_MS: "int",
  MEMRAIN_CHAT_USER_DAY_USD: "string",
  MEMRAIN_CHRONICLE_TZ: "string",
  MEMRAIN_CHRONICLE_WRITE_BUDGET_USD: "string",
  MEMRAIN_CHUNK_OVERLAP: "int",
  MEMRAIN_CODE_EMBED_MAX_USD: "string",
  MEMRAIN_CODE_PATHS: "string",
  MEMRAIN_CODE_PRUNE: "flag",
  MEMRAIN_CODE_SECRET_SCAN: "flag",
  MEMRAIN_CODE_SWEEP_DELAY_MS: "int",
  MEMRAIN_CONCEPTS_BUDGET_USD: "string",
  MEMRAIN_CONCEPTS_MODEL: "string",
  MEMRAIN_CONFIG_PATH: "string",
  MEMRAIN_CONNECTORS_ENABLED: "flag",
  MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY: "int",
  MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "int",
  MEMRAIN_CONNECTOR_BACKPRESSURE_QUEUE: "int",
  MEMRAIN_CONNECTOR_FACTS_MODEL: "string",
  MEMRAIN_CONNECTOR_GAP_HEAL_MINUTES: "int",
  MEMRAIN_CONNECTOR_KEK: "string",
  MEMRAIN_CONNECTOR_KEK_FILE: "string",
  MEMRAIN_CONNECTOR_MASS_DELETE_ITEMS: "int",
  MEMRAIN_CONNECTOR_MASS_DELETE_MIN: "int",
  MEMRAIN_CONNECTOR_MASS_DELETE_PCT: "string",
  MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "int",
  MEMRAIN_CONNECTOR_PRIVATE_SENDERS: "string",
  MEMRAIN_CONNECTOR_REQUEST_TIMEOUT_MS: "int",
  MEMRAIN_CONNECTOR_RETENTION_DAYS_CALENDAR: "string",
  MEMRAIN_CONNECTOR_RETENTION_DAYS_CHAT: "string",
  MEMRAIN_CONNECTOR_RETENTION_DAYS_FILE: "string",
  MEMRAIN_CONNECTOR_RETENTION_DAYS_MAIL: "string",
  MEMRAIN_CONNECTOR_RETENTION_DAYS_MEETING: "string",
  MEMRAIN_CONNECTOR_STALL_DAYS: "int",
  MEMRAIN_CONTENT_SANITY_DISABLE: "string",
  MEMRAIN_CONTENT_SANITY_JUNK_PATTERNS: "flag",
  MEMRAIN_CONTEXTUAL_LLM: "flag",
  MEMRAIN_CONTEXTUAL_LLM_BUDGET_USD: "string",
  MEMRAIN_CONTEXTUAL_LLM_DOC_MAX_CHARS: "int",
  MEMRAIN_CONTEXTUAL_RETRIEVAL: "flag",
  MEMRAIN_CONTEXT_CORE_MAX_CHARS: "int",
  MEMRAIN_CONTEXT_CORE_SLUGS: "string",
  MEMRAIN_CONTEXT_FRESH_HEAD: "flag",
  MEMRAIN_CONTEXT_NEWER_MENTIONS: "flag",
  MEMRAIN_CONTRADICTIONS_MODEL: "string",
  MEMRAIN_CONTROL_URL: "string",
  MEMRAIN_COSINE_RESCORE: "flag",
  MEMRAIN_CURATION_BOOST: "string",
  MEMRAIN_CYCLE: "flag",
  MEMRAIN_CYCLE_FIRST_TICK_DELAY_MS: "int",
  MEMRAIN_CYCLE_FRESHNESS_ENFORCE: "flag",
  MEMRAIN_CYCLE_FRESHNESS_FAIL_HOURS: "int",
  MEMRAIN_CYCLE_FRESHNESS_WARN_HOURS: "int",
  MEMRAIN_CYCLE_GC: "flag",
  MEMRAIN_CYCLE_MAX_USD_PER_DAY: "string",
  MEMRAIN_CYCLE_PHASE_TIMEOUT_MS: "int",
  MEMRAIN_CYCLE_RSS_LOG: "flag",
  MEMRAIN_CYCLE_SKIP_PHASES: "string",
  MEMRAIN_DAEMONS: "flag",
  MEMRAIN_DAEMONS_DISABLED: "string",
  MEMRAIN_DAEMON_CATCHUP_MAX_AGE_S: "int",
  MEMRAIN_DAILY_BUDGET_USD: "string",
  MEMRAIN_DEEP_MODEL: "string",
  MEMRAIN_DEEP_SYNTH: "flag",
  MEMRAIN_DEEP_SYNTH_BUDGET_USD: "string",
  MEMRAIN_DEEP_SYNTH_MAX_QUESTIONS: "int",
  MEMRAIN_DEPLOYMENT_IDENTITY: "string",
  MEMRAIN_DIGEST: "flag",
  MEMRAIN_DIGEST_ADVICE: "flag",
  MEMRAIN_DIGEST_TIME: "string",
  MEMRAIN_DIGEST_TIMEZONE: "string",
  MEMRAIN_DOCTOR_JOB_WEDGE_SEC: "int",
  MEMRAIN_DOCTOR_PER_SOURCE: "flag",
  MEMRAIN_DREAM_INTERVAL_S: "int",
  MEMRAIN_DREAM_STALE_DAYS: "int",
  MEMRAIN_DREAM_SYNTHESIS: "flag",
  MEMRAIN_DREAM_SYNTHESIS_MAX_CONCEPTS: "int",
  MEMRAIN_DREAM_SYNTHESIS_MAX_DOCS: "int",
  MEMRAIN_DREAM_SYNTHESIS_MAX_TAKES: "int",
  MEMRAIN_DREAM_SYNTHESIS_MIN_GRADED: "int",
  MEMRAIN_DRIFT: "flag",
  MEMRAIN_DRIFT_BUDGET_USD: "string",
  MEMRAIN_DRIFT_COOLDOWN_HOURS: "int",
  MEMRAIN_DRIFT_MAX_CANDIDATES: "int",
  MEMRAIN_DRIFT_MODEL: "string",
  MEMRAIN_EMBED_CONCURRENCY: "int",
  MEMRAIN_EMBED_DIM: "int",
  MEMRAIN_EMBED_GAPS: "flag",
  MEMRAIN_EMBED_GAPS_MAX_PER_CYCLE: "int",
  MEMRAIN_EVENT_LOOP_WATCHDOG_MS: "int",
  MEMRAIN_EMBED_MAX_INFLIGHT: "int",
  MEMRAIN_EMBED_TIMEOUT_MS: "int",
  MEMRAIN_ENABLE_DCR: "flag",
  MEMRAIN_ENABLE_DCR_INSECURE: "flag",
  MEMRAIN_ENRICH_THIN: "flag",
  MEMRAIN_ENRICH_THIN_BUDGET_USD: "string",
  MEMRAIN_ENRICH_THIN_DAILY_USD: "string",
  MEMRAIN_ENRICH_THIN_COOLDOWN_HOURS: "int",
  MEMRAIN_ENRICH_THIN_MAX_PAGES: "int",
  MEMRAIN_ENRICH_THIN_THRESHOLD: "int",
  MEMRAIN_ENRICH_THIN_TYPES: "string",
  MEMRAIN_ENTITY_ANCHOR: "flag",
  MEMRAIN_EXPANSION_MODEL: "string",
  MEMRAIN_EXTRACT_STALE_BATCH: "int",
  MEMRAIN_EXTRACT_TIME_BUDGET_MS: "int",
  MEMRAIN_FACTS_BACKFILL: "flag",
  MEMRAIN_BEDROCK_BATCH: "flag",
  MEMRAIN_BEDROCK_BATCH_ROLE_ARN: "string",
  MEMRAIN_BEDROCK_BATCH_BUCKET: "string",
  MEMRAIN_BEDROCK_BATCH_PREFIX: "string",
  MEMRAIN_FACTS_BACKFILL_BUDGET_USD: "string",
  MEMRAIN_FACTS_BUDGET_USD: "string",
  MEMRAIN_FACTS_DEDUP: "flag",
  MEMRAIN_FACTS_DEDUP_LLM: "flag",
  MEMRAIN_FACTS_EXTRACTION: "flag",
  MEMRAIN_FACTS_EXTRACT_MODEL: "string",
  MEMRAIN_FACTS_FENCE: "flag",
  MEMRAIN_FACTS_JUNK_FILTER: "flag",
  MEMRAIN_FACTS_MAX_WINDOWS: "int",
  MEMRAIN_FACTS_MODEL: "string",
  MEMRAIN_FACTS_WRITE_BUDGET_USD: "string",
  MEMRAIN_FACT_DECAY: "flag",
  MEMRAIN_FACT_TYPES: "flag",
  MEMRAIN_FEEDBACK: "flag",
  MEMRAIN_FILE_EXTRACT_MAX_BYTES: "int",
  MEMRAIN_FILE_EXTRACT_MAX_CHARS: "int",
  MEMRAIN_FILE_EXTRACT_MAX_MEMORY_MB: "int",
  MEMRAIN_FILE_EXTRACT_MAX_PARTS: "int",
  MEMRAIN_FILE_EXTRACT_MAX_ROWS: "int",
  MEMRAIN_FILE_EXTRACT_TIMEOUT_MS: "int",
  MEMRAIN_FOLDER_WATCH: "flag",
  MEMRAIN_FOLDER_WATCH_DEBOUNCE_MS: "int",
  MEMRAIN_FOLDER_WATCH_POLL: "flag",
  MEMRAIN_GAZETTEER: "flag",
  MEMRAIN_GITHUB_MAX_REPOS: "int",
  MEMRAIN_GITHUB_TOKEN: "string",
  MEMRAIN_GOOGLE_OAUTH_CLIENT_ID: "string",
  MEMRAIN_GOOGLE_OAUTH_CLIENT_SECRET: "string",
  MEMRAIN_GRADE_MIN_AGE_DAYS: "int",
  MEMRAIN_GRAPH_RERANK: "flag",
  MEMRAIN_GRAPH_RERANK_BUDGET_USD: "string",
  MEMRAIN_GRAPH_SIGNALS: "flag",
  MEMRAIN_GRAPH_SIGNALS_FLOOR: "string",
  MEMRAIN_HNSW_ZOMBIE_SWEEP: "flag",
  MEMRAIN_HOST: "string",
  MEMRAIN_HOT_MEMORY_META: "flag",
  MEMRAIN_HTTP_CORS_ORIGIN: "string",
  MEMRAIN_HTTP_TRUST_PROXY: "flag",
  MEMRAIN_IMAGE_OCR: "flag",
  MEMRAIN_IMAGE_OCR_DAILY_USD: "string",
  MEMRAIN_INGEST_EXTRACT_MAX_INFLIGHT: "int",
  MEMRAIN_INGEST_MAX_BYTES: "int",
  MEMRAIN_INGEST_TRANSCRIPT_MAX_BYTES: "int",
  MEMRAIN_INTENT_LLM: "flag",
  MEMRAIN_INTENT_MODEL: "string",
  MEMRAIN_INTERNAL_TOKEN: "string",
  MEMRAIN_JOBS_WORKER: "flag",
  MEMRAIN_JOB_CONCURRENCY: "int",
  MEMRAIN_JOB_LLM_HALT: "flag",
  MEMRAIN_JOB_STALL_GRACE_MS: "int",
  MEMRAIN_JOB_COALESCE: "flag",
  MEMRAIN_JOB_WAITING_TTL_HOURS: "int",
  MEMRAIN_JOB_QUOTA: "string",
  MEMRAIN_JOB_TIMEOUT_MS: "int",
  MEMRAIN_KEYWORD_ONLY: "flag",
  MEMRAIN_LINKS_STALE_MAX_PER_CYCLE: "int",
  MEMRAIN_LINK_VERB_INFER: "flag",
  MEMRAIN_LLM_MAX_INFLIGHT: "int",
  MEMRAIN_LLM_REASONING_TIMEOUT_MS: "int",
  MEMRAIN_LLM_TIMEOUT_MS: "int",
  MEMRAIN_LLM_UTILITY_TIMEOUT_MS: "int",
  MEMRAIN_LOCK_STEAL_GRACE_SECONDS: "int",
  MEMRAIN_LOG_REQUESTS: "flag",
  MEMRAIN_LOOPS_EXTRACT: "flag",
  MEMRAIN_LOOPS_EXTRACT_CHATS: "flag",
  MEMRAIN_LOOPS_EXTRACT_DAYS: "int",
  MEMRAIN_LOOPS_EXTRACT_FILES: "flag",
  MEMRAIN_LOOPS_EXTRACT_FIREFLIES: "flag",
  MEMRAIN_LOOPS_EXTRACT_MAIL: "flag",
  MEMRAIN_LOOPS_EXTRACT_MEETINGS: "flag",
  MEMRAIN_LOOPS_EXTRACT_NOTES: "flag",
  MEMRAIN_LOOPS_EXTRACT_TELEGRAM: "flag",
  MEMRAIN_LOOPS_EXTRACT_VOICE: "flag",
  MEMRAIN_LOOPS_FRESH_DAYS: "int",
  MEMRAIN_LOOPS_REPLY_JUDGE: "flag",
  MEMRAIN_MAINTENANCE: "flag",
  MEMRAIN_MAXPOOL: "flag",
  MEMRAIN_MAX_BODY_BYTES: "int",
  MEMRAIN_MAX_FENCES_PER_PAGE: "int",
  MEMRAIN_MAX_MARKUP_RATIO: "string",
  MEMRAIN_MAX_TYPE_RATIO: "string",
  MEMRAIN_MCP_FORCE_SURFACE: "string",
  MEMRAIN_MCP_INSTRUCTIONS: "string",
  MEMRAIN_MCP_LENIENT_ARGS: "flag",
  MEMRAIN_MCP_MAX_RESULT_BYTES: "int",
  MEMRAIN_MCP_RATE_LIMIT_PER_TOKEN_PER_MINUTE: "int",
  MEMRAIN_MCP_TOOL_PACKS: "string",
  MEMRAIN_MEETING_TIMELINE: "flag",
  MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID: "string",
  MEMRAIN_MICROSOFT_OAUTH_CLIENT_SECRET: "string",
  MEMRAIN_MICROSOFT_OAUTH_TENANT: "string",
  MEMRAIN_MICROSOFT_REQUESTS_PER_RUN: "int",
  MEMRAIN_MIGRATE_BACKOFF_MS: "string",
  MEMRAIN_MIGRATION_LOCK_TIMEOUT: "string",
  MEMRAIN_MIGRATION_STATEMENT_TIMEOUT: "string",
  MEMRAIN_NEARDUP_JACCARD: "string",
  MEMRAIN_NO_DB_CONFIG: "flag",
  MEMRAIN_NO_SANITY: "flag",
  MEMRAIN_NOTIFICATIONS_RETENTION_DAYS: "int",
  MEMRAIN_NOTIFY_WEBHOOK_SECRET: "string",
  MEMRAIN_NOTIFY_WEBHOOK_SECRET_FILE: "string",
  MEMRAIN_NOTIFY_WEBHOOK_URL: "string",
  MEMRAIN_OAUTH_REFRESH_REUSE_REVOKE: "flag",
  MEMRAIN_OAUTH_REQUIRE_LOGIN: "flag",
  MEMRAIN_ONBOARD_IMPORT_MAX_USD: "string",
  MEMRAIN_OPERATOR: "string",
  MEMRAIN_ORPHAN_EXCLUDE_EXTRA: "string",
  MEMRAIN_ORPHAN_EXCLUDE_WRITERS: "string",
  MEMRAIN_OUTPUT_REDACTION: "flag",
  MEMRAIN_OVERNIGHT: "flag",
  MEMRAIN_OWNER_ENTITY: "string",
  MEMRAIN_OWNER_NAMES: "string",
  MEMRAIN_PAGE_BLOCK_BYTES: "int",
  MEMRAIN_PAGE_MAX_BYTES: "int",
  MEMRAIN_PAGE_MIRROR_SYNC: "flag",
  MEMRAIN_PAGE_WARN_BYTES: "int",
  MEMRAIN_PARSE_TIMEOUT_MS: "int",
  MEMRAIN_PATTERNS: "flag",
  MEMRAIN_PATTERNS_BUDGET_USD: "string",
  MEMRAIN_PATTERNS_LOOKBACK_DAYS: "int",
  MEMRAIN_PATTERNS_MAX_REFLECTIONS: "int",
  MEMRAIN_PATTERNS_MIN_EVIDENCE: "int",
  MEMRAIN_PATTERNS_REFLECTION_PREFIX: "string",
  MEMRAIN_PGLITE_AUTO_ANALYZE: "flag",
  MEMRAIN_PGLITE_NO_LOCK: "flag",
  MEMRAIN_PG_APPLICATION_NAME: "string",
  MEMRAIN_PG_POOL_MAX: "int",
  MEMRAIN_PG_POOL_PROCESSES: "int",
  MEMRAIN_PG_POOL_RESERVE: "flag",
  MEMRAIN_PG_POOLER: "string",
  MEMRAIN_PG_PREPARE: "flag",
  MEMRAIN_PG_SSLMODE: "string",
  MEMRAIN_PG_SSL_ROOT_CERT: "string",
  MEMRAIN_PRICING_OVERRIDES: "string",
  MEMRAIN_PG_STATEMENT_TIMEOUT_MS: "int",
  MEMRAIN_POSTGRES_DIRECT_URL: "string",
  MEMRAIN_POSTGRES_URL: "string",
  MEMRAIN_PROBE_CONTRADICTIONS: "flag",
  MEMRAIN_EDGE_CONTRADICTIONS: "flag",
  MEMRAIN_EDGE_CONTRADICTIONS_DAILY_USD: "string",
  MEMRAIN_PEOPLE_SYNTH: "flag",
  MEMRAIN_PEOPLE_SYNTH_DAILY_USD: "string",
  MEMRAIN_PEOPLE_SYNTH_SOURCE: "string",
  MEMRAIN_PROBE_CONTRADICTIONS_BUDGET_USD: "string",
  MEMRAIN_PROBE_VERDICT_TTL_DAYS: "int",
  MEMRAIN_PROVIDER_LEASES: "string",
  MEMRAIN_PROVIDER_LEASE_TTL_S: "int",
  MEMRAIN_PROVIDER_LEASE_WAIT_MS: "int",
  MEMRAIN_PUBLIC_AUTH: "string",
  MEMRAIN_PUBLIC_BEARER: "string",
  MEMRAIN_PUBLIC_READ_BODIES: "flag",
  MEMRAIN_PUBLIC_URL: "string",
  MEMRAIN_PUBLIC_WRITE: "flag",
  MEMRAIN_PUBLISHED_FEEDS: "string",
  MEMRAIN_QUERY_CACHE: "flag",
  MEMRAIN_QUERY_CACHE_SEMANTIC: "flag",
  MEMRAIN_QUERY_CACHE_SIM: "string",
  MEMRAIN_QUERY_CACHE_TTL: "int",
  MEMRAIN_QUERY_EMBED_TIMEOUT_MS: "int",
  MEMRAIN_QUERY_EXPANSION: "flag",
  MEMRAIN_QUIET_HOURS: "string",
  MEMRAIN_RECENCY_BOOST: "string",
  MEMRAIN_RECENCY_DECAY: "string",
  MEMRAIN_RECHUNK_SWEEP: "flag",
  MEMRAIN_RECHUNK_SWEEP_MAX: "int",
  MEMRAIN_RECHUNK_SWEEP_MAX_CHARS: "int",
  MEMRAIN_REEMBED_ON_SIGNATURE_CHANGE: "flag",
  MEMRAIN_REFLECTIONS: "flag",
  MEMRAIN_REFLECTIONS_BUDGET_USD: "string",
  MEMRAIN_REFLECTIONS_LOOKBACK_DAYS: "int",
  MEMRAIN_REFLECTIONS_MAX_TRANSCRIPTS: "int",
  MEMRAIN_REFLECTIONS_SOURCE: "string",
  MEMRAIN_RELATIONAL_ARM: "flag",
  MEMRAIN_RELATIONAL_ARM_WEIGHT: "string",
  MEMRAIN_RELATIONAL_CHAIN: "flag",
  MEMRAIN_RELATIONAL_LLM: "flag",
  MEMRAIN_RELATIONAL_LLM_BUDGET_USD: "string",
  MEMRAIN_RELATIONAL_RERANK_PIN: "string",
  MEMRAIN_REMEDIATION_MAX_USD: "string",
  MEMRAIN_REQUEST_LOG_CALLERS: "flag",
  MEMRAIN_REQUEST_LOG_DB: "flag",
  MEMRAIN_REQUEST_LOG_RETENTION_DAYS: "int",
  MEMRAIN_REQUIRE_MEMBER: "flag",
  MEMRAIN_REQUIRE_POSTGRES: "flag",
  MEMRAIN_REQUIRE_WRITE_PRECONDITION: "string",
  MEMRAIN_RERANK: "flag",
  MEMRAIN_RERANK_BEDROCK_MODEL: "string",
  MEMRAIN_RERANK_GATE: "string",
  MEMRAIN_RERANK_MODEL: "string",
  MEMRAIN_RERANK_PROVIDER: "string",
  MEMRAIN_RERANK_REGION: "string",
  MEMRAIN_RERANK_TIMEOUT_MS: "int",
  MEMRAIN_RERANK_WINDOW: "int",
  MEMRAIN_SALIENCE_HIGH_TAGS: "string",
  MEMRAIN_SANITY_DISPOSITION: "string",
  MEMRAIN_SANITY_LITERALS_FILE: "string",
  MEMRAIN_SEARCH_COLLAPSE: "flag",
  MEMRAIN_SEARCH_EXCLUDE: "string",
  MEMRAIN_SEARCH_MAX_CONCURRENT: "int",
  MEMRAIN_SEARCH_MODE: "string",
  MEMRAIN_SEARCH_SNIPPET_CHARS: "int",
  MEMRAIN_SECRET_SCAN_ALLOW: "string",
  MEMRAIN_SECRET_SCAN_DISPOSITION: "string",
  MEMRAIN_SECRET_SCAN_ECHO: "flag",
  MEMRAIN_SECRET_SCAN_HIGH_ENTROPY: "flag",
  MEMRAIN_SKILLOPT_ENABLED: "flag",
  MEMRAIN_SKILLOPT_MAX_USD: "string",
  MEMRAIN_SKILLS_DIR: "string",
  MEMRAIN_SLACK_OAUTH_CLIENT_ID: "string",
  MEMRAIN_SLACK_OAUTH_CLIENT_SECRET: "string",
  MEMRAIN_SLACK_REQUESTS_PER_RUN: "int",
  MEMRAIN_SMTP_ALLOW_PRIVATE: "flag",
  MEMRAIN_SMTP_FROM: "string",
  MEMRAIN_SMTP_HOST: "string",
  MEMRAIN_SMTP_PORT: "int",
  MEMRAIN_SMTP_SECURITY: "string",
  MEMRAIN_SMTP_USER: "string",
  MEMRAIN_SLACK_SHARED_WINDOW_BYTES: "int",
  MEMRAIN_STAY_SIGNED_IN_DAYS: "int",
  MEMRAIN_SUPERVISED: "flag",
  MEMRAIN_SYNTHESIS_ONCE_PER_DAY: "flag",
  MEMRAIN_SYNTH_PAGES: "flag",
  MEMRAIN_TAKE_AUTO_RESOLVE: "flag",
  MEMRAIN_TAKE_EMBED: "flag",
  MEMRAIN_TAKE_ENSEMBLE: "flag",
  MEMRAIN_TAKE_ENSEMBLE_BUDGET_USD: "string",
  MEMRAIN_TAKE_ENSEMBLE_JUDGES: "int",
  MEMRAIN_TELEGRAM_CONCURRENCY: "int",
  MEMRAIN_TENANT_FAIL_CLOSED: "flag",
  MEMRAIN_TENANT_ID: "string",
  MEMRAIN_TEST_PGLITE_TEMPLATE: "string",
  MEMRAIN_THINK: "flag",
  MEMRAIN_THINK_AUTO_ANCHOR: "flag",
  MEMRAIN_THINK_BUDGET_USD: "string",
  MEMRAIN_THINK_MODEL: "string",
  MEMRAIN_THINK_OUTPUT_TOKENS: "int",
  MEMRAIN_THINK_QUOTE_VERIFY: "flag",
  MEMRAIN_TIMELINE_ANCHOR: "flag",
  MEMRAIN_TIMEZONE: "string",
  MEMRAIN_TITLE_ARM: "flag",
  MEMRAIN_TITLE_BOOST: "string",
  MEMRAIN_TRACK_RETRIEVAL: "flag",
  MEMRAIN_TRAJECTORY_REGRESSION_THRESHOLD: "string",
  MEMRAIN_TRANSCRIPT_MAX_FILE_BYTES: "int",
  MEMRAIN_TYPED_LINKS: "flag",
  MEMRAIN_UTILITY_MODEL: "string",
  MEMRAIN_VAULT_PATH: "string",
  MEMRAIN_VAULT_PATHS: "string",
  MEMRAIN_VERSION: "string",
  MEMRAIN_WASM_DIR: "string",
  MEMRAIN_WIKILINK_CANONICALIZE: "flag",
  MEMRAIN_WIKILINK_TRGM: "string",
  MEMRAIN_WORKER_DRAIN_MS: "int",
  MEMRAIN_WORTH_GATE: "flag",
  MEMRAIN_WRITE_GATE_AGENT: "string",
  MEMRAIN_WRITE_GATE_EXTERNAL: "string",
  MEMRAIN_WRITE_GATE_QUARANTINE_SOURCES: "string",
  MEMRAIN_WRITE_GATE_ROWS: "string",
};

/**
 * Whole numbers whose reader puts its own default (or limit) in place of anything outside these bounds
 * (core/notifications: health.ts, store.ts): stored, they would be shown and not used.
 */
const INT_BOUNDS: Readonly<Record<string, readonly [min: number, max: number]>> = {
  MEMRAIN_ALERT_CONNECTOR_STALL_HOURS: [1, 999_999],
  MEMRAIN_ALERT_CONNECTOR_STALL_HOURS_MAIL: [1, 999_999],
  MEMRAIN_ALERT_DISK_CLEAR_PERCENT: [1, 99],
  MEMRAIN_ALERT_DISK_LOW_GB: [1, 999_999],
  MEMRAIN_ALERT_DISK_LOW_PERCENT: [1, 99],
  MEMRAIN_ALERT_JOBS_FAILING_COUNT: [1, 999_999],
  MEMRAIN_ALERT_WEBHOOK_FAILING_COUNT: [1, 999_999],
  MEMRAIN_NOTIFICATIONS_RETENTION_DAYS: [1, Number.MAX_SAFE_INTEGER],
};

export type ConfigValidation = { ok: true; value: string } | { ok: false; error: string };

export function validateConfigValue(key: string, value: string, force = false): ConfigValidation {
  const canon = canonicalKey(key);
  if (!Object.hasOwn(CONFIG_KEY_TYPES, canon)) {
    if (force) return { ok: true, value };
    const hint = nearest(canon, Object.keys(CONFIG_KEY_TYPES));
    return { ok: false, error: (isRuntimeConfigKey(key) ? `unknown key '${key}'` : `key '${key}' is outside the knob alphabet`) +
      (hint ? `; did you mean ${hint}?` : "") + "; use --force only for a deliberate custom key" };
  }
  const type = CONFIG_KEY_TYPES[canon];
  if (type === "flag") {
    const flag = value.trim().toLowerCase();
    if (["1", "true", "on", "yes"].includes(flag)) return { ok: true, value: "1" };
    if (["0", "false", "off", "no"].includes(flag)) return { ok: true, value: "0" };
    return { ok: false, error: `${canon} requires a boolean (1/0, true/false, on/off, yes/no)` };
  }
  if (type === "int") {
    const n = Number(value.trim());
    if (!/^[+-]?\d+$/.test(value.trim()) || !Number.isSafeInteger(n)) {
      return { ok: false, error: `${canon} requires a safe integer` };
    }
    const maxDays = canon === LOOPS_FRESH_DAYS_KEY ? MAX_FRESH_DAYS : canon === LOOPS_EXTRACT_DAYS_KEY ? MAX_EXTRACT_DAYS : canon === "MEMRAIN_STAY_SIGNED_IN_DAYS" ? 30 : null;
    if (maxDays !== null && (n < 1 || n > maxDays)) {
      return { ok: false, error: `${canon} takes a number of days from 1 to ${maxDays}` };
    }
    const bounds = Object.hasOwn(INT_BOUNDS, canon) ? INT_BOUNDS[canon]! : null;
    if (bounds !== null && (n < bounds[0] || n > bounds[1])) {
      return { ok: false, error: `${canon} takes a whole number ${bounds[1] === Number.MAX_SAFE_INTEGER ? `of ${bounds[0]} or more` : `from ${bounds[0]} to ${bounds[1]}`}` };
    }
    return { ok: true, value: String(n) };
  }
  if (canon === "MEMRAIN_JOB_QUOTA") {
    try {
      parseJobQuota(value);
    } catch (err) {
      return { ok: false, error: `${canon} ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (canon === "MEMRAIN_JOB_WAITING_TTL_HOURS" && Number(value.trim()) < 0) {
    return { ok: false, error: `${canon} requires 0 (off) or a number of hours` };
  }
  if (canon === PRICING_OVERRIDES_ENV) {
    try {
      parsePricingOverrides(value);
    } catch (err) {
      return { ok: false, error: `${canon} ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (canon === PUBLISHED_FEEDS_ENV) {
    try {
      parsePublishedFeeds(value);
    } catch (err) {
      return { ok: false, error: `${canon} ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (canon === "MEMRAIN_DIGEST_TIME" && parseDigestTime(value) === null) {
    return { ok: false, error: `${canon} takes a time of day as HH:MM, 24-hour (07:00)` };
  }
  if (canon === "MEMRAIN_DIGEST_TIMEZONE" || canon === "MEMRAIN_TIMEZONE") {
    const tz = validTimeZone(value);
    if (tz === null) return { ok: false, error: `${canon} takes an IANA time zone such as Europe/Berlin or America/New_York` };
    return { ok: true, value: tz };
  }
  if (canon === "MEMRAIN_QUIET_HOURS") {
    if (parseQuietHours(value) === null) return { ok: false, error: `${canon} takes HH:MM-HH:MM, 24-hour and at least one hour long (22:00-06:00), or off` };
    return { ok: true, value: value.trim().toLowerCase() };
  }
  if (canon === "MEMRAIN_SMTP_HOST") {
    const host = checkSmtpHost(value);
    return host === null ? { ok: false, error: `${canon} takes a host name such as smtp.example.com (no https://, no port)` } : { ok: true, value: host };
  }
  if (canon === "MEMRAIN_SMTP_PORT" && !(Number(value.trim()) >= 1 && Number(value.trim()) <= 65535)) {
    return { ok: false, error: `${canon} takes a port number, 1 to 65535 (587 or 465)` };
  }
  if (canon === "MEMRAIN_SMTP_SECURITY") {
    const sec = parseSmtpSecurity(value);
    return sec === null ? { ok: false, error: `${canon} takes starttls, tls or none` } : { ok: true, value: sec };
  }
  if (canon === "MEMRAIN_SMTP_USER") {
    const user = checkSmtpUser(value);
    return user === null ? { ok: false, error: `${canon} takes one line of text` } : { ok: true, value: user };
  }
  if (canon === "MEMRAIN_SMTP_FROM") {
    const problem = smtpFromProblem(value);
    if (problem !== null) return { ok: false, error: `${canon}: ${problem}; write Name <address@your-domain> or a bare address` };
  }
  if (canon === "MEMRAIN_OWNER_NAMES") {
    const names = value.split(/[,\n;]/).map((n) => n.trim()).filter((n) => n !== "");
    if (names.length > 20) return { ok: false, error: `${canon} takes at most 20 names` };
    const bad = names.find((n) => n.length < 2 || n.length > 80 || /[@/<>]/.test(n));
    if (bad !== undefined) return { ok: false, error: `${canon} takes plain names, 2 to 80 characters each, separated by commas (no addresses)` };
    return { ok: true, value: names.join(", ") };
  }
  if (canon === PRIVATE_SENDERS_ENV) {
    const { invalid } = parsePrivateSenders(value);
    if (invalid.length > 0) return { ok: false, error: `${canon} takes addresses and @domain entries; not one: ${invalid.slice(0, 3).join(", ")}` };
  }
  return { ok: true, value };
}

export async function checkRuntimeConfigValues(engine: Engine): Promise<CheckVerdict> {
  const rows = await listRuntimeConfig(engine);
  const issues = rows.flatMap(row => {
    const validation = validateConfigValue(row.key, row.value);
    if (!validation.ok) return [`${row.key}: ${Object.hasOwn(CONFIG_KEY_TYPES, canonicalKey(row.key)) ? "invalid value" : "unknown key"}`];
    return validation.value === row.value ? [] : [`${row.key}: noncanonical value`];
  });
  return { name: "runtime-config-values", ok: true, status: issues.length ? "warn" : "ok",
    detail: issues.length ? `${issues.length} row(s) need review: ${issues.slice(0, 20).join(", ")}; nothing rewritten` : "all stored keys and values are canonical" };
}
