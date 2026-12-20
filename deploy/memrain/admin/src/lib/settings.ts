// The Settings page's view of GET /admin/api/settings: how a setting's state
// and origin read to the owner, search, filters and grouping. No DOM, so the
// root test runner can load it.
import type { RouteName } from "./route.ts";
import { daemonLabel } from "./automation.ts";

export type SettingClass = "secret" | "infra" | "behaviour" | "dead";
export type SettingOrigin = "env" | "env_empty" | "db" | "default";
export type SettingLockReason = "environment" | "env_only" | "secret";

/** One row of GET /admin/api/settings (core/settings-effective.ts EffectiveSetting). */
export interface SettingView {
  key: string;
  type: "flag" | "int" | "string";
  default: string | null;
  domain: string;
  class: SettingClass;
  scope: "global" | "per_daemon" | "per_spend_path";
  apply: "live" | "restart";
  risk: "low" | "step_up" | "guard";
  paid: boolean;
  overriddenBy?: "search_mode" | "per_call";
  label: string;
  doc: string;
  value: string | null;
  origin: SettingOrigin;
  /** The value is shown with parts hidden (a feed URL's token), so an editor starts empty. */
  masked?: boolean;
  /** A stored value nobody has changed since the new-install defaults wrote it (core/fresh-install.ts). */
  setAtInstall?: boolean;
  set?: boolean;
  source?: string;
  locked: boolean;
  lockReason?: SettingLockReason;
  dbValue: string | null;
  dbUpdatedAt: string | null;
  /** The stored row's revision; a save names it so a change made meanwhile is caught. */
  dbRevision?: number | null;
  pendingRestart: boolean;
  /** Guards only: the values the admin may set it to now. Empty: changed on the host only. */
  guardAllowed?: string[];
  invalid?: string;
}

/** One change sent to POST /admin/api/settings. */
export interface SettingChangeBody {
  key: string;
  value: string | null;
  expected_revision: number | null;
}

/** A refused change as POST /admin/api/settings reports it (core/settings-write.ts). */
export interface SettingWriteError {
  error: string;
  message: string;
  current?: { value: string | null; revision: number | null };
}

export type SettingWriteResult = { key: string; ok: true; applied: "live" | "restart" } | ({ key: string; ok: false } & SettingWriteError);

export interface SettingsAuditEntry {
  id: string;
  at: string;
  actor: string;
  via: string;
  action: string;
  key: string | null;
  old_value: string | null;
  new_value: string | null;
  apply: string | null;
}

export interface SettingsReport {
  settings: SettingView[];
  pending: string[];
  /** `version`: the image's `git describe` stamp (deploy.sh), "dev" when unstamped. */
  process: { started_at: string; supervised: boolean; version?: string };
  database: "ok" | "unavailable" | "disabled";
  /** Safe boot (core/settings-boot.ts): the process runs the last known-good settings. Null when unread. */
  safe_boot?: { safe_mode: boolean; known_good_at: string | null; known_good_revision?: number | null } | null;
}

/** The alert switches and their thresholds, and the other notification settings, for the Notifications page. */
export function notificationSettings(list: readonly SettingView[]): SettingView[] {
  return list.filter((s) => s.class !== "dead" && (s.domain === "alerts" || s.key.startsWith("MEMRAIN_NOTIF")))
    .sort((a, b) => a.key.localeCompare(b.key));
}

/** The brain-wide daily budget, then every daemon and paid-path cap, for the Autonomy page. */
export function capSettings(list: readonly SettingView[]): SettingView[] {
  const caps = list.filter((s) => s.scope === "per_daemon" || s.scope === "per_spend_path").sort((a, b) => a.key.localeCompare(b.key));
  return [...list.filter((s) => s.key === "MEMRAIN_DAILY_BUDGET_USD"), ...caps];
}

/** A `git describe --tags --always --dirty` stamp read apart: the release, the commit, commits after it, local edits. */
export function versionParts(stamp: string): { version: string; commit: string | null; ahead: number; dirty: boolean } {
  const dirty = stamp.endsWith("-dirty");
  const core = dirty ? stamp.slice(0, -"-dirty".length) : stamp;
  const after = /^(.+)-(\d+)-g([0-9a-f]{4,40})$/.exec(core);
  if (after) return { version: after[1]!, commit: after[3]!, ahead: Number(after[2]), dirty };
  if (/^[0-9a-f]{7,40}$/.test(core)) return { version: "untagged", commit: core, ahead: 0, dirty };
  return { version: core, commit: null, ahead: 0, dirty };
}

/** How long since `startedAt`, in the two largest units. */
export function uptimeText(startedAt: string, now: number): string {
  const min = Math.floor(Math.max(0, now - Date.parse(startedAt)) / 60_000);
  if (min < 1) return "under a minute";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 === 0 ? `${h} h` : `${h} h ${min % 60} min`;
  return h % 24 === 0 ? `${Math.floor(h / 24)} d` : `${Math.floor(h / 24)} d ${h % 24} h`;
}

export type StateTone = "on" | "off" | "value" | "muted";

function flagOf(v: string): boolean | null {
  const t = v.trim().toLowerCase();
  if (/^(?:1|on|true|yes)\b/.test(t)) return true;
  if (/^(?:0|off|false|no)\b/.test(t)) return false;
  return null;
}

/** What the setting is now, in words: ON/OFF for a switch, Set/Not set for a secret, else the value. */
export function stateText(s: SettingView): { text: string; tone: StateTone } {
  if (s.class === "secret") return s.set ? { text: "Set", tone: "on" } : { text: "Not set", tone: "off" };
  if (s.origin === "env_empty") return { text: "Empty", tone: "muted" };
  const shown = s.value ?? s.default;
  if (shown === null || shown === "") return { text: "Built-in", tone: "muted" };
  if (s.type === "flag") {
    const on = flagOf(shown);
    if (on !== null) return on ? { text: "ON", tone: "on" } : { text: "OFF", tone: "off" };
  }
  return { text: shown, tone: "value" };
}

export function originLabel(s: SettingView): string {
  switch (s.lockReason) {
    case "secret": return "Secret";
    case "env_only": return "Environment only";
    case "environment": return s.origin === "env_empty" ? "Locked by environment (empty)" : "Locked by environment";
    default: return s.origin === "db" ? "Database" : "Default";
  }
}

/** Why the setting cannot be changed here and what would change that; null when nothing locks it. */
export function lockText(s: SettingView): string | null {
  const row = s.dbValue === null ? "" : ` The database value (${s.dbValue}) is ignored.`;
  switch (s.lockReason) {
    case "secret":
      return `A secret: only whether it is set is shown.${s.source ? ` The server fetches it from ${s.source} unless the host names another secret.` : ""}`;
    case "env_only":
      return `Only the server environment can set this: it is read before the database, or it guards security.${row}`;
    case "environment":
      return (s.origin === "env_empty"
        ? "The server environment sets this to an empty value, so it behaves as the default."
        : "The server environment sets this.") +
        `${row} To manage it here, remove it from the host .env file and the compose environment: block.`;
    default:
      return null;
  }
}

/**
 * How a row may be edited here: a switch, a free value, a choice among the
 * tighter values of a guard, a guard that only the host can change, or not at
 * all (locked, secret, test-only).
 */
export type EditMode = "toggle" | "input" | "choice" | "host" | "none";

export function editMode(s: SettingView): EditMode {
  if (s.locked || s.class !== "behaviour") return "none";
  if (s.risk === "guard") return s.guardAllowed && s.guardAllowed.length > 0 ? "choice" : "host";
  return s.type === "flag" ? "toggle" : "input";
}

export function choiceLabel(s: SettingView, v: string): string {
  if (s.type === "flag") return v === "1" ? "On" : v === "0" ? "Off" : v;
  return v;
}

/** The client's mirror of the server's value rules, so most typos never make a round trip. Null when fine. */
export function draftProblem(s: SettingView, v: string): string | null {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(v)) return "Keep it on one line.";
  if (v.trim() === "") return "Enter a value, or reset it to the default.";
  if (new TextEncoder().encode(v).length > 4096) return "Keep it under 4096 bytes.";
  if (s.type === "int" && !/^[+-]?\d+$/.test(v.trim())) return "Enter a whole number.";
  if (s.type === "string" && /_USD(?:_|$)/.test(s.key)) {
    const n = Number(v.trim());
    if (!Number.isFinite(n) || n < 0) return "Enter a dollar amount of 0 or more.";
  }
  return null;
}

const sentence = (m: string) => (/[.!?]$/.test(m) ? m : `${m}.`);

/** A refused change in words the owner can act on. */
export function writeErrorText(e: SettingWriteError): string {
  if (e.error === "conflict") {
    const now = e.current?.value ?? null;
    return `Someone changed this since the page loaded. It is now ${now === null ? "back to its default" : now}.`;
  }
  return sentence(e.message || "The change was refused");
}

/** An audit entry's change, old → new; a missing side is the default. */
export function auditChange(e: Pick<SettingsAuditEntry, "action" | "old_value" | "new_value">): string {
  return `${e.old_value ?? "default"} → ${e.new_value ?? "default"}`;
}

export type SettingsFilter = "all" | "changed" | "locked" | "pending";

/** Server labels made plain: the per-task and per-feature caps and a few terse alert names. */
export function plainLabel(label: string): string {
  const daemon = /^Daemon (\S+): most USD per day$/.exec(label);
  if (daemon) return `${daemonLabel(daemon[1]!)}: most it may spend a day (USD)`;
  const path = /^Paid path (\S+): most USD per day$/.exec(label);
  if (path) return `Paid feature ${path[1]}: most it may spend a day (USD)`;
  return PLAIN[label] ?? label;
}
const PLAIN: Record<string, string> = {
  "Alert: disk space low": "Warn when disk space is low",
  "Alert disk low percent": "Warn when free disk space is below (%)",
  "Notifications retention days": "Keep closed notifications for (days)",
};

export function filterSettings(list: readonly SettingView[], filter: SettingsFilter, query: string): SettingView[] {
  const q = query.trim().toLowerCase();
  return list.filter((s) => {
    if (s.class === "dead") return false;
    if (filter === "changed" && s.origin !== "db" && s.origin !== "env") return false;
    if (filter === "locked" && !s.locked) return false;
    if (filter === "pending" && !s.pendingRestart) return false;
    return q === "" || `${s.label}\n${plainLabel(s.label)}\n${s.key}\n${s.doc}`.toLowerCase().includes(q);
  });
}

export function classCounts(list: readonly SettingView[]): { behaviour: number; guard: number; infra: number; secret: number; hidden: number } {
  const c = { behaviour: 0, guard: 0, infra: 0, secret: 0, hidden: 0 };
  for (const s of list) {
    if (s.class === "dead") c.hidden++;
    else if (s.class === "behaviour") c[s.risk === "guard" ? "guard" : "behaviour"]++;
    else c[s.class]++;
  }
  return c;
}

const GROUPS: readonly [string, string][] = [
  ["alerts", "Alerts"],
  ["search", "Search & ranking"],
  ["facts", "Facts"],
  ["models", "Models"],
  ["chat", "Chat & agents"],
  ["connectors", "Connectors"],
  ["cycle", "Background work"],
  ["ingest", "Ingest & indexing"],
  ["spend", "Spend & budgets"],
  ["security", "Security"],
  ["system", "Server & infrastructure"],
  ["other", "Other"],
  ["secrets", "Secrets"],
];

export interface SettingGroup { id: string; title: string; items: SettingView[] }

/** Groups in a fixed order, empty ones left out; secrets get their own group whatever their domain. */
export function groupSettings(list: readonly SettingView[]): SettingGroup[] {
  const by = new Map<string, SettingView[]>();
  for (const s of list) {
    const id = s.class === "secret" ? "secrets" : GROUPS.some(([g]) => g === s.domain) ? s.domain : "other";
    by.set(id, [...(by.get(id) ?? []), s]);
  }
  return GROUPS.filter(([id]) => by.has(id)).map(([id, title]) => ({ id, title, items: by.get(id)! }));
}

export interface RelatedHit { terms: readonly string[]; title: string; route: RouteName; note: string }

// Settings that live on their own objects, so search can point at them.
const RELATED: readonly RelatedHit[] = [
  {
    terms: ["grant", "grants", "credential", "credentials", "token", "permissions", "read set", "read-shared"],
    title: "Credential grants",
    route: "agents",
    note: "Which sources an access token reads: CLI-only for now, collections coming. OAuth clients are edited under Connect an app → Permissions.",
  },
  {
    terms: ["facts", "fact extraction", "connector", "item cap", "account cap"],
    title: "Per-account fact extraction and caps",
    route: "connections",
    note: "Each connected account's fact extraction and caps live on its card under Connections.",
  },
  {
    terms: ["alert", "alerts", "notification", "notifications", "notify"],
    title: "Alerts",
    route: "notifications",
    note: "Alert switches and their thresholds are also under Notifications, beside the alerts they raise.",
  },
  {
    terms: ["owner only", "owner-only", "federated", "sharing", "private", "access"],
    title: "Source sharing",
    route: "access",
    note: "Who reads each source is set under Access.",
  },
  {
    terms: ["daemon", "pause", "autonomy", "spend path", "caps", "spend cap", "budget"],
    title: "Daemons, paid paths and their caps",
    route: "autonomy",
    note: "Pause or resume background work, and set each daemon's and paid path's spend cap, under Autonomy.",
  },
];

export function relatedHits(query: string): RelatedHit[] {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];
  return RELATED.filter((r) => r.terms.some((t) => t.includes(q) || q.includes(t)));
}
