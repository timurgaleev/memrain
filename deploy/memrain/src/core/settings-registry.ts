/**
 * The settings registry: one definition for every typed config key
 * (CONFIG_KEY_TYPES stays the type source) plus the cap families read under
 * constructed names. Each definition says what kind of setting it is, so the
 * admin never shows a secret's value and never offers the database a key only
 * the environment may set:
 *
 *   secret     a credential or a URL that can carry one: shown as set/unset only
 *   infra      read before the database or by a guard: environment only
 *   behaviour  everything else; a `guard` risk marks the security switches
 *   dead       read by no running code (tests only): hidden
 *
 * Help text and documented defaults come from settings-docs.generated.ts,
 * generated from docs/CONFIGURATION.md (scripts/gen-settings-docs.ts).
 */
import { CONFIG_KEY_TYPES, validateConfigValue, type ConfigValueType } from "./runtime-config-schema.ts";
import { canonicalKey, isEnvOnlyKey, isNeverStoredKey, isSensitiveConfigKey } from "./runtime-config.ts";
import { SETTINGS_DOCS } from "./settings-docs.generated.ts";
import { maskPublishedFeeds, PUBLISHED_FEEDS_ENV } from "./published-works-config.ts";

export type SettingClass = "secret" | "infra" | "behaviour" | "dead";
export type SettingApply = "live" | "restart";
export type SettingRisk = "low" | "step_up" | "guard";
export type SettingScope = "global" | "per_daemon" | "per_spend_path";
export type SettingDomain =
  | "alerts" | "connectors" | "search" | "spend" | "models" | "facts" | "cycle" | "security" | "chat" | "ingest" | "system" | "other";

export interface SettingDef {
  /** Canonical `MEMRAIN_` name. */
  key: string;
  type: ConfigValueType;
  /** The documented default, as written in CONFIGURATION.md; null when the docs give none. */
  default: string | null;
  domain: SettingDomain;
  class: SettingClass;
  scope: SettingScope;
  /** A restart, unless the key is in LIVE_KEYS: its readers look at the environment on every use (settings_live_apply.test.ts). */
  apply: SettingApply;
  risk: SettingRisk;
  /** Secrets, and values whose key name reads as a credential: never shown. */
  sensitive: boolean;
  /** The docs mark it as costing money. */
  paid: boolean;
  /** A search mode or a per-call option can override this brain-wide default. */
  overriddenBy?: "search_mode" | "per_call";
  /** Guards the admin may tighten: the values its reader honours, loosest first. */
  guardOrder?: readonly string[];
  /** The type rule a stored value must pass; null = ok. */
  validate: (v: string) => string | null;
  /** How a value is shown (admin, change history) when parts of it can be credentials, such as a feed URL's token. */
  mask?: (v: string) => string;
  label: string;
  doc: string;
}

const SECRET_KEYS = new Set([
  "ADMIN_BOOTSTRAP", "CONNECTOR_KEK", "CONNECTOR_KEK_FILE",
  "CONTROL_URL", "GITHUB_TOKEN", "GOOGLE_OAUTH_CLIENT_SECRET", "INTERNAL_TOKEN", "MICROSOFT_OAUTH_CLIENT_SECRET",
  "NOTIFY_WEBHOOK_SECRET", "NOTIFY_WEBHOOK_SECRET_FILE", "NOTIFY_WEBHOOK_URL", "POSTGRES_DIRECT_URL", "POSTGRES_URL",
  "PUBLIC_BEARER", "SLACK_OAUTH_CLIENT_SECRET",
].map((k) => `MEMRAIN_${k}`));

const INFRA_KEYS = new Set([
  "ASSUME_PUBLIC", "AUDIT_DIR", "BOOT_CODE_SWEEP", "CODE_PATHS", "CONFIG_PATH", "CYCLE", "DEPLOYMENT_IDENTITY",
  "EMBED_DIM", "ENABLE_DCR_INSECURE", "EVENT_LOOP_WATCHDOG_MS", "GOOGLE_OAUTH_CLIENT_ID", "HOST",
  "HTTP_CORS_ORIGIN", "HTTP_TRUST_PROXY", "JOBS_WORKER", "LOCK_STEAL_GRACE_SECONDS", "MAINTENANCE", "MAXPOOL",
  "MCP_FORCE_SURFACE", "MICROSOFT_OAUTH_CLIENT_ID", "MICROSOFT_OAUTH_TENANT", "MIGRATE_BACKOFF_MS",
  "MIGRATION_LOCK_TIMEOUT", "MIGRATION_STATEMENT_TIMEOUT", "NO_DB_CONFIG", "ONBOARD_IMPORT_MAX_USD", "OPERATOR",
  "PGLITE_AUTO_ANALYZE", "PGLITE_NO_LOCK", "PG_APPLICATION_NAME", "PG_POOLER", "PG_POOL_MAX", "PG_POOL_PROCESSES",
  "PG_POOL_RESERVE", "PG_PREPARE", "PG_STATEMENT_TIMEOUT_MS", "PUBLIC_AUTH", "PUBLIC_URL", "REQUIRE_MEMBER",
  "REQUIRE_POSTGRES", "SKILLS_DIR", "SLACK_OAUTH_CLIENT_ID", "SUPERVISED",
  "TENANT_ID", "VAULT_PATH", "VAULT_PATHS", "VERSION", "WASM_DIR",
].map((k) => `MEMRAIN_${k}`));

const DEAD_KEYS = new Set(["MEMRAIN_TEST_PGLITE_TEMPLATE"]);

/** Security switches: the admin may only ever tighten these (plan D4). */
export const GUARD_KEYS: readonly string[] = [
  "PUBLIC_WRITE", "PUBLIC_READ_BODIES", "TENANT_FAIL_CLOSED", "OAUTH_REQUIRE_LOGIN", "OAUTH_REFRESH_REUSE_REVOKE",
  "ENABLE_DCR", "OUTPUT_REDACTION", "SECRET_SCAN_DISPOSITION", "SECRET_SCAN_ALLOW", "SECRET_SCAN_HIGH_ENTROPY",
  "SECRET_SCAN_ECHO", "CODE_SECRET_SCAN", "WRITE_GATE_AGENT", "WRITE_GATE_EXTERNAL", "WRITE_GATE_QUARANTINE_SOURCES",
  "WRITE_GATE_ROWS", "REQUIRE_WRITE_PRECONDITION", "CONTENT_SANITY_DISABLE", "NO_SANITY", "SANITY_DISPOSITION",
  "MCP_RATE_LIMIT_PER_TOKEN_PER_MINUTE", "MAX_BODY_BYTES", "INGEST_MAX_BYTES",
].map((k) => `MEMRAIN_${k}`);
const GUARDS = new Set(GUARD_KEYS);

/**
 * The values each guard's reader honours, loosest first, and the one an unset
 * guard falls back to. From the admin a guard only moves up its order; a guard
 * missing here (an allowlist, a byte or rate cap) has no single safe
 * direction and is changed on the host only.
 */
const GUARD_ORDER: Readonly<Record<string, { order: readonly string[]; fallback: string; aliases?: Readonly<Record<string, string>> }>> = {
  MEMRAIN_PUBLIC_WRITE: { order: ["1", "0"], fallback: "0" },
  MEMRAIN_PUBLIC_READ_BODIES: { order: ["1", "0"], fallback: "0" },
  MEMRAIN_ENABLE_DCR: { order: ["1", "0"], fallback: "0" },
  MEMRAIN_NO_SANITY: { order: ["1", "0"], fallback: "0" },
  MEMRAIN_TENANT_FAIL_CLOSED: { order: ["0", "1"], fallback: "0" },
  MEMRAIN_OAUTH_REQUIRE_LOGIN: { order: ["0", "1"], fallback: "1" },
  MEMRAIN_OAUTH_REFRESH_REUSE_REVOKE: { order: ["0", "1"], fallback: "0" },
  MEMRAIN_OUTPUT_REDACTION: { order: ["0", "1"], fallback: "1" },
  MEMRAIN_SECRET_SCAN_HIGH_ENTROPY: { order: ["0", "1"], fallback: "1" },
  MEMRAIN_SECRET_SCAN_ECHO: { order: ["0", "1"], fallback: "1" },
  MEMRAIN_CODE_SECRET_SCAN: { order: ["0", "1"], fallback: "1" },
  MEMRAIN_SECRET_SCAN_DISPOSITION: { order: ["flag", "redact", "reject"], fallback: "redact" },
  MEMRAIN_SANITY_DISPOSITION: { order: ["quarantine", "reject"], fallback: "quarantine" },
  MEMRAIN_WRITE_GATE_EXTERNAL: { order: ["off", "flag", "quarantine", "reject"], fallback: "flag" },
  MEMRAIN_WRITE_GATE_AGENT: { order: ["off", "flag", "quarantine"], fallback: "off" },
  MEMRAIN_WRITE_GATE_ROWS: { order: ["off", "flag", "quarantine"], fallback: "flag" },
  MEMRAIN_REQUIRE_WRITE_PRECONDITION: { order: ["off", "warn", "refuse"], fallback: "off", aliases: { 1: "refuse", true: "refuse" } },
};

/** A guard value in its reader's spelling, or null when the reader does not honour it. */
export function guardMode(key: string, raw: string): string | null {
  const g = GUARD_ORDER[key];
  if (!g) return null;
  if (CONFIG_KEY_TYPES[key] === "flag") {
    const r = validateConfigValue(key, raw);
    return r.ok ? r.value : null;
  }
  const v = raw.trim().toLowerCase();
  return g.order.includes(v) ? v : g.aliases?.[v] ?? null;
}

/**
 * Where a guard stands in its order: a missing row is its fallback; a stored
 * value not in reader spelling counts as the tightest, so no write can
 * loosen a guard whose current state is unclear. Null for a guard with no order.
 */
export function guardRank(key: string, stored: string | null): number | null {
  const g = GUARD_ORDER[key];
  if (!g) return null;
  if (stored === null) return g.order.indexOf(g.fallback);
  const i = g.order.indexOf(stored);
  return i >= 0 ? i : g.order.length - 1;
}

/** A guard's value an unset falls back to, or null for a guard with no order. */
export function guardFallback(key: string): string | null {
  return GUARD_ORDER[key]?.fallback ?? null;
}

/**
 * Keys whose readers look at the environment on every use, so a save from the
 * admin is projected into the running process at once (runtime-config.ts
 * projectLiveSetting) instead of waiting for a restart.
 */
const LIVE_KEYS = new Set([
  PUBLISHED_FEEDS_ENV, "MEMRAIN_RERANK", "MEMRAIN_RERANK_PROVIDER", "MEMRAIN_REQUEST_LOG_CALLERS", "MEMRAIN_DIGEST", "MEMRAIN_DIGEST_ADVICE", "MEMRAIN_DIGEST_TIME", "MEMRAIN_DIGEST_TIMEZONE",
  "MEMRAIN_TIMEZONE", "MEMRAIN_QUIET_HOURS",
  // Every part of the panel's one Search quality choice, so that a level never applies half now and half after a restart.
  "MEMRAIN_SEARCH_MODE", "MEMRAIN_RERANK_WINDOW", "MEMRAIN_CONTEXTUAL_LLM", "MEMRAIN_GRAPH_SIGNALS", "MEMRAIN_COSINE_RESCORE", "MEMRAIN_RELATIONAL_ARM", "MEMRAIN_QUERY_EXPANSION",
  "MEMRAIN_LOOPS_EXTRACT", "MEMRAIN_LOOPS_EXTRACT_MAIL", "MEMRAIN_LOOPS_EXTRACT_MEETINGS", "MEMRAIN_LOOPS_EXTRACT_FIREFLIES", "MEMRAIN_LOOPS_EXTRACT_VOICE", "MEMRAIN_LOOPS_EXTRACT_TELEGRAM", "MEMRAIN_LOOPS_EXTRACT_CHATS",
  "MEMRAIN_LOOPS_EXTRACT_NOTES", "MEMRAIN_LOOPS_EXTRACT_FILES", "MEMRAIN_LOOPS_EXTRACT_DAYS", "MEMRAIN_LOOPS_FRESH_DAYS", "MEMRAIN_OWNER_NAMES",
  "MEMRAIN_SMTP_HOST", "MEMRAIN_SMTP_PORT", "MEMRAIN_SMTP_SECURITY", "MEMRAIN_SMTP_USER", "MEMRAIN_SMTP_FROM", "MEMRAIN_STAY_SIGNED_IN_DAYS",
]);

const MASKS: Readonly<Record<string, (v: string) => string>> = { [PUBLISHED_FEEDS_ENV]: maskPublishedFeeds };

const OVERRIDDEN_BY: Readonly<Record<string, SettingDef["overriddenBy"]>> = {
  MEMRAIN_RERANK: "search_mode",
  MEMRAIN_QUERY_EXPANSION: "search_mode",
  MEMRAIN_GRAPH_SIGNALS: "search_mode",
  MEMRAIN_COSINE_RESCORE: "search_mode",
  MEMRAIN_RELATIONAL_ARM: "search_mode",
  MEMRAIN_BACKLINK_BOOST: "search_mode",
  MEMRAIN_GRAPH_RERANK: "per_call",
};

const LABELS: Readonly<Record<string, string>> = {
  MEMRAIN_RERANK: "Best match first",
  MEMRAIN_ALERT_SOURCE_UNREAD: "Alert: a source nobody reads",
  MEMRAIN_ALERT_CONNECTOR_STALLED: "Alert: a connector stalled",
  MEMRAIN_ALERT_CLIENT_SECRET_ENDING: "Alert: an app secret ends soon",
  MEMRAIN_ALERT_DISK_LOW: "Alert: disk space low",
  MEMRAIN_ALERT_FOLDER_STOPPED: "Alert: a folder stopped",
  MEMRAIN_ALERT_JOBS_FAILING: "Alert: jobs failing",
  MEMRAIN_ALERT_WEBHOOK_FAILING: "Alert: webhook failing",
  MEMRAIN_ALERT_TELEGRAM_WEBHOOK: "Alert: Telegram webhook",
  MEMRAIN_PUBLIC_BEARER: "Public bearer",
  MEMRAIN_CONNECTOR_KEK: "Connector key",
  MEMRAIN_POSTGRES_URL: "Database URL",
  MEMRAIN_DAILY_BUDGET_USD: "Daily budget (USD)",
  MEMRAIN_DIGEST_ADVICE: "Today's priorities",
  MEMRAIN_DIGEST_TIME: "Morning digest time",
  MEMRAIN_DIGEST_TIMEZONE: "Morning digest time zone",
  MEMRAIN_TIMEZONE: "Memrain's time zone",
  MEMRAIN_QUIET_HOURS: "Quiet hours",
  MEMRAIN_SMTP_HOST: "Email: SMTP server",
  MEMRAIN_SMTP_PORT: "Email: SMTP port",
  MEMRAIN_SMTP_SECURITY: "Email: connection security",
  MEMRAIN_SMTP_USER: "Email: SMTP user name",
  MEMRAIN_SMTP_FROM: "Email: From address",
  MEMRAIN_SMTP_ALLOW_PRIVATE: "Email: allow a local relay",
  MEMRAIN_LOOPS_EXTRACT: "Promises and follow-ups",
  MEMRAIN_LOOPS_EXTRACT_MAIL: "Promises and follow-ups: mail",
  MEMRAIN_LOOPS_EXTRACT_MEETINGS: "Promises and follow-ups: Teams meetings",
  MEMRAIN_LOOPS_EXTRACT_FIREFLIES: "Promises and follow-ups: Fireflies meetings",
  MEMRAIN_LOOPS_EXTRACT_VOICE: "Promises and follow-ups: VoiceNotes meetings",
  MEMRAIN_LOOPS_EXTRACT_TELEGRAM: "Promises and follow-ups: Telegram notes",
  MEMRAIN_LOOPS_EXTRACT_CHATS: "Promises and follow-ups: chats",
  MEMRAIN_LOOPS_EXTRACT_NOTES: "Promises and follow-ups: notes and AI chats",
  MEMRAIN_LOOPS_EXTRACT_FILES: "Promises and follow-ups: documents",
  MEMRAIN_LOOPS_EXTRACT_DAYS: "How far back to look for promises (days)",
  MEMRAIN_LOOPS_FRESH_DAYS: "Keep promises on the list for (days)",
  MEMRAIN_OWNER_NAMES: "Names people call you",
  MEMRAIN_STAY_SIGNED_IN_DAYS: "Stay signed in (days)",
  MEMRAIN_REQUEST_LOG_CALLERS: "Where calls come from",
};

const WORDS: Readonly<Record<string, string>> = {
  USD: "USD", MCP: "MCP", LLM: "LLM", OAUTH: "OAuth", PG: "Postgres", PGLITE: "PGLite", HNSW: "HNSW", URL: "URL",
  ID: "ID", KEK: "key", DCR: "DCR", MS: "(ms)", S: "(s)", GB: "GB", API: "API", PAT: "PAT", AWS: "AWS", HTTP: "HTTP",
  CORS: "CORS", CSV: "CSV", RRF: "RRF", TTL: "TTL", WASM: "WASM", DB: "database", MAXPOOL: "max pool", TRGM: "trigram",
};

function labelOf(key: string): string {
  if (LABELS[key]) return LABELS[key];
  const words = key.replace(/^MEMRAIN_/, "").split("_").map((w) => WORDS[w] ?? w.toLowerCase());
  const s = words.join(" ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const DOMAIN_RULES: readonly [RegExp, SettingDomain][] = [
  [/^ALERT_/, "alerts"],
  [/^SMTP_/, "alerts"],
  [/_MODEL$/, "models"],
  [/(^|_)FACTS?(_|$)/, "facts"],
  [/USD|BUDGET|SPEND|_COST|PRICING|BEDROCK_BATCH/, "spend"],
  [/^(CONNECTOR|GMAIL|GOOGLE|MICROSOFT|SLACK|GITHUB|TELEGRAM|OUTLOOK|CALENDAR|DRIVE|SHAREPOINT|ONEDRIVE|WEBHOOK|VOICENOTES|IMAP|MAIL)/, "connectors"],
  [/^(CHAT|AGENT|THINK|ASK)/, "chat"],
  [/WRITE_GATE|SECRET_SCAN|SANITY|REDACTION|OAUTH|^PUBLIC_|TENANT|RATE_LIMIT|DCR|PRECONDITION|TRUST|FOLDER_RULE|STAY_SIGNED_IN/, "security"],
  [/^(RANK|RERANK|SEARCH|ALIAS|RECENCY|NEARDUP|GRAPH|QUERY|VECTOR|KEYWORD|EXPANSION|INTENT|HNSW|EMBED|COSINE|RELATIONAL|BACKLINK|CONTEXTUAL|WIKILINK|TYPED_LINKS|ENTITY)/, "search"],
  [/^(INGEST|MAX_BODY|PAGE_|CONTENT_|CHUNK|CODE_|VAULT|MAX_MARKUP|WORTH)/, "ingest"],
  [/^(CYCLE|DREAM|JOB|WORKER|DAEMON|DEEP_SYNTH|SYNTH|SWEEP|DOCTOR|TAKE|CHRONICLE|BACKFILL)/, "cycle"],
];

const SECTION_DOMAINS: readonly [string, SettingDomain][] = [
  ["1.", "system"], ["2.", "search"], ["3.", "cycle"], ["4.", "cycle"], ["5.", "security"], ["6.", "cycle"],
];

function domainOf(key: string, cls: SettingClass, section: string): SettingDomain {
  if (cls === "infra") return "system";
  if (cls === "secret") return "security";
  const suffix = key.replace(/^MEMRAIN_/, "");
  for (const [re, d] of DOMAIN_RULES) if (re.test(suffix)) return d;
  for (const [prefix, d] of SECTION_DOMAINS) if (section.startsWith(prefix)) return d;
  return "other";
}

function classOf(key: string): SettingClass {
  if (SECRET_KEYS.has(key) || isNeverStoredKey(key)) return "secret";
  if (INFRA_KEYS.has(key) || isEnvOnlyKey(key)) return "infra";
  if (DEAD_KEYS.has(key)) return "dead";
  return "behaviour";
}

// Money, models, connector limits, paths, knobs that delete data on a schedule (retention, prune), the
// rerank provider (its price differs), whether apps' addresses are kept, and where email goes (a changed SMTP server or From would carry the
// digest, and the password, elsewhere), and how long a sign-in lasts.
const STEP_UP_RE = /USD|BUDGET|PRICING|BEDROCK_BATCH|_MODEL$|^MEMRAIN_(?:CHAT|AGENT_|CONNECTOR_|RERANK_PROVIDER$|SMTP_|STAY_SIGNED_IN_DAYS$|REQUEST_LOG_CALLERS$)|_REQUESTS_PER_RUN$|_PATHS?$|_DIR$|_FILE$|_RETENTION_DAYS$|_PRUNE$/;

// Every *_USD string key is read as a non-negative dollar amount; anything else drops the cap (budget.ts envCapUsd).
const USD_KEY_RE = /_USD(?:_|$)/;

// Saved before 99 was the most they take: their reader counts any larger number as 99, so the row goes on. A new one is refused (settings-write.ts).
const OUTGROWN_RE = /^MEMRAIN_ALERT_DISK_(?:LOW|CLEAR)_PERCENT$/;

function typeRule(key: string, type: ConfigValueType): (v: string) => string | null {
  return (v) => {
    if (OUTGROWN_RE.test(key) && /^\d{3,6}$/.test(v.trim()) && Number(v) > 99) return null;
    const r = validateConfigValue(key, v);
    if (!r.ok) return r.error;
    if (GUARD_ORDER[key] && type === "string" && guardMode(key, v) === null) {
      return `${key} must be one of ${GUARD_ORDER[key].order.join(", ")}`;
    }
    if (type === "string" && USD_KEY_RE.test(key)) return usdCap(v);
    return null;
  };
}

function typedDef(key: string): SettingDef {
  const type = CONFIG_KEY_TYPES[key]!;
  const docs = SETTINGS_DOCS[key];
  const cls = classOf(key);
  const cost = docs?.cost ?? "";
  // The cost column reads "free", "cheap (Haiku)", "paid (Titan)", or "—" when not priced.
  const paid = /^(?:paid|cheap)/i.test(cost);
  return {
    key,
    type,
    default: docs?.default ? docs.default : null,
    domain: domainOf(key, cls, docs?.section ?? ""),
    class: cls,
    scope: "global",
    apply: LIVE_KEYS.has(key) && cls === "behaviour" ? "live" : "restart",
    risk: GUARDS.has(key) ? "guard" : STEP_UP_RE.test(key) || paid ? "step_up" : "low",
    sensitive: cls === "secret" || isSensitiveConfigKey(key),
    paid,
    ...(OVERRIDDEN_BY[key] ? { overriddenBy: OVERRIDDEN_BY[key] } : {}),
    ...(GUARD_ORDER[key] ? { guardOrder: GUARD_ORDER[key].order } : {}),
    validate: typeRule(key, type),
    ...(MASKS[key] ? { mask: MASKS[key] } : {}),
    label: labelOf(key),
    doc: docs?.doc || "Not documented yet.",
  };
}

// MEMRAIN_DAEMON_<NAME>_MAX_USD_PER_DAY|RUN (core/daemons/caps.ts) and
// MEMRAIN_SPEND_PATH_<ROLE>_MAX_USD_PER_DAY (core/budget.ts).
const DAEMON_CAP_RE = /^MEMRAIN_DAEMON_([A-Z0-9_]+)_MAX_USD_PER_(DAY|RUN)$/;
const PATH_CAP_RE = /^MEMRAIN_SPEND_PATH_([A-Z0-9_]+)_MAX_USD_PER_DAY$/;

function usdCap(v: string): string | null {
  const n = Number(v.trim());
  return v.trim() !== "" && Number.isFinite(n) && n >= 0 ? null : "requires a dollar amount of 0 or more";
}

function familyDef(key: string): SettingDef | null {
  const daemon = DAEMON_CAP_RE.exec(key);
  const path = daemon ? null : PATH_CAP_RE.exec(key);
  if (!daemon && !path) return null;
  const name = (daemon?.[1] ?? path![1]!).toLowerCase();
  return {
    key,
    type: "string",
    default: null,
    domain: "spend",
    class: "behaviour",
    scope: daemon ? "per_daemon" : "per_spend_path",
    apply: "restart",
    risk: "step_up",
    sensitive: false,
    paid: true,
    validate: usdCap,
    label: daemon ? `Daemon ${name}: most USD per ${daemon[2]!.toLowerCase()}` : `Paid path ${name}: most USD per day`,
    doc: daemon
      ? `Spend ceiling for the ${name} daemon. The brain-wide daily budget binds first whenever it is lower.`
      : `Day cap for the ${name} paid path, added to the run cap it always had.`,
  };
}

/** Every typed key, sorted by key. */
export function settingsRegistry(): readonly SettingDef[] {
  return Object.keys(CONFIG_KEY_TYPES).sort().map(typedDef);
}

/** The definition for a key under either brand prefix, a cap family instance included; null when unknown. */
export function settingDef(key: string): SettingDef | null {
  const canon = canonicalKey(key);
  if (Object.hasOwn(CONFIG_KEY_TYPES, canon)) return typedDef(canon);
  return familyDef(canon);
}
