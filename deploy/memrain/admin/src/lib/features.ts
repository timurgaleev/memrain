// The Features page's registry: each card is a plain name over one or more
// Settings keys, so a switch here saves exactly what the Settings row saves.
// Costs come from docs/CONFIGURATION.md's cost column and the cap settings it
// names, read live from GET /admin/api/settings. What a feature is called and
// what its page says is in feature-text.ts. Choices that are no feature of
// their own, such as where the digest goes, are on My settings. No DOM, so the
// root test runner can load it.
import { buildHash } from "./route.ts";
import { editMode, stateText, type SettingView } from "./settings.ts";
import { FEATURE_TEXT, type FeatureId, type FeatureText } from "./feature-text.ts";
import type { ConnectorsReport, DaemonsReport } from "./automation.ts";

export const LIMIT_KEY = "MEMRAIN_DAILY_BUDGET_USD";
export const ZONE_KEY = "MEMRAIN_TIMEZONE";
export const QUIET_KEY = "MEMRAIN_QUIET_HOURS";
/** The quiet hours of a brain that set none, and when the nightly work runs with quiet hours off. */
export const DEFAULT_QUIET = "06:00-08:00";
/** The zone of quiet hours and the digest while no zone is chosen. */
const DEFAULT_ZONE = "Europe/Berlin";
/** What the one-click limit stores: the amount docs/CONFIGURATION.md suggests. */
export const SUGGESTED_LIMIT = "1.00";

/** Something another part of Memrain must have before a card does anything. */
export type Need =
  /** The daily spending limit: the page offers the one-click amount beside it. */
  | { kind: "limit" }
  /** A switch that must be on, or a setting that must hold one of `values`; `off` is what its card says while it is not. */
  | { kind: "setting"; key: string; label: string; off: string; values?: readonly string[] }
  /** The background tasks must not all be paused. A "task" asks for that too. */
  | { kind: "unpaused" }
  | { kind: "connector_key" }
  | { kind: "mailbox" }
  | { kind: "task"; daemon: string; label: string };

type Caps = (key: string, fallback: string) => string;

export interface FeatureItem {
  key: string;
  /** Only on a card with several switches. */
  name?: string;
  /**
   * "amount": the daily limit; "level": the Search quality level, which stands for several settings; "time": a time of day (HH:MM); "timezone": an IANA zone;
   * "hours": a window of the day (HH:MM-HH:MM) or off;
   * "text": free text; "owner_source": the id of a source only the owner reads; "days": a whole number of days from 1 to `maxDays` (365).
   */
  kind?: "amount" | "level" | "time" | "timezone" | "hours" | "text" | "owner_source" | "days";
  maxDays?: number;
  /** A short help behind the item's own (i) icon. */
  help?: string;
  /** The empty field's placeholder, for a "text" item. */
  placeholder?: string;
  /** The price line when the docs mark the key as paid; a free key reads "Free". */
  price?: (caps: Caps) => string;
  /** What a usual night of it costs, for the question before the main switch goes on. */
  about?: string;
  /** Refuses every paid call while no daily limit is set (a `requiresBrainCap` path: chat, background tasks). */
  gated?: boolean;
}

/** A switch row of the card and the settings of the feature's page. */
interface FeatureParts {
  /** Features that stop when this one is switched off. */
  stops?: readonly FeatureId[];
  needs?: readonly Need[];
  items: readonly FeatureItem[];
  /** A card-level price line, for a card whose switches carry their own. */
  price?: (caps: Caps) => string;
  /** The first item is a main switch over the others: off stops them all and each keeps its choice. Switched on while none is chosen, it starts this one. */
  starts?: string;
  /** Work that always runs: the card says so and has no switch. */
  always?: boolean;
  /** A card with no switch here: it opens the page that holds them. */
  link?: { href: string; label: string };
}

export interface Feature extends FeatureParts, FeatureText { id: FeatureId }

export interface FeatureGroup { id: string; title: string; intro: string; features: readonly Feature[] }

const feature = (id: FeatureId, parts: FeatureParts): Feature => ({ id, ...FEATURE_TEXT[id], ...parts });

const needSetting = (key: string, label: string, off = `“${label}” is off`, values?: readonly string[]): Need =>
  ({ kind: "setting", key, label, off, ...(values ? { values } : {}) });
const daemons = needSetting("MEMRAIN_DAEMONS", "background tasks", "background tasks are off");
const connectors = needSetting("MEMRAIN_CONNECTORS_ENABLED", "connected accounts", "connected accounts are off");
const upTo = (key: string, fallback: string, per: string) => (c: Caps) => `Up to ${c(key, fallback)} ${per}`;

export const FEATURE_GROUPS: readonly FeatureGroup[] = [
  {
    id: "day",
    title: "Your day",
    intro: "What Memrain puts in front of you each day.",
    features: [
      feature("digest", {
        stops: ["priorities"],
        needs: [daemons, { kind: "task", daemon: "digest", label: "Morning digest" }],
        items: [
          { key: "MEMRAIN_DIGEST", name: "Morning digest" },
          { key: "MEMRAIN_DIGEST_TIME", name: "Time", kind: "time" },
          { key: "MEMRAIN_DIGEST_TIMEZONE", name: "Time zone", kind: "timezone", help: "Only for the digest. Until you choose one, Memrain's own time zone counts." },
        ],
        link: { href: "#me", label: "Choose where it goes" },
      }),
      feature("priorities", {
        needs: [needSetting("MEMRAIN_DIGEST", "Morning digest"), daemons, { kind: "task", daemon: "digest", label: "Morning digest" }, { kind: "task", daemon: "digest_advice", label: "Today's priorities" }],
        items: [{ key: "MEMRAIN_DIGEST_ADVICE", name: "Today's priorities", gated: true,
          price: (c) => `About $0.10 a day, up to ${c("MEMRAIN_DAEMON_DIGEST_ADVICE_MAX_USD_PER_DAY", "1")} a day` }],
        link: { href: "#me", label: "Choose its language" },
      }),
      feature("promises", {
        needs: [daemons, { kind: "task", daemon: "loops_extract", label: "Promises and follow-ups" }],
        link: { href: "#notifications", label: "See what was set aside" },
        items: [
          { key: "MEMRAIN_LOOPS_EXTRACT", name: "Promises and follow-ups", gated: true, price: (c) => `Up to ${c("MEMRAIN_DAEMON_LOOPS_EXTRACT_MAX_USD_PER_DAY", "0.50")} a day` },
          { key: "MEMRAIN_LOOPS_EXTRACT_MAIL", name: "Mail", help: "Mail from shops, banks, delivery services and other automatic senders adds nothing to the list. Mail older than 30 days is read only when you wrote in the thread." },
          { key: "MEMRAIN_LOOPS_EXTRACT_VOICE", name: "Meetings from VoiceNotes", help: "Everything VoiceNotes records: calls in Zoom, Teams, Google Meet and Slack, and meetings in person." },
          { key: "MEMRAIN_LOOPS_EXTRACT_MEETINGS", name: "Meetings from Teams", help: "Transcripts from a connected Microsoft account." },
          { key: "MEMRAIN_LOOPS_EXTRACT_FIREFLIES", name: "Meetings from Fireflies", help: "Transcripts from a connected Fireflies account. Goes with Teams until it is set here." },
          { key: "MEMRAIN_LOOPS_EXTRACT_TELEGRAM", name: "Telegram notes", help: "What you send to your Telegram bot. Goes with VoiceNotes until it is set here." },
          { key: "MEMRAIN_LOOPS_EXTRACT_CHATS", name: "Chats", help: "Slack and Teams, one day at a time." },
          {
            key: "MEMRAIN_LOOPS_EXTRACT_NOTES", name: "Notes and AI chats",
            help: "Notes you wrote, and what you typed to an AI assistant. A note somebody else wrote is never read. A promise with no date ahead is kept aside, not put on the list. Ticking off or deleting the line closes it.",
          },
          {
            key: "MEMRAIN_LOOPS_EXTRACT_FILES", name: "Documents",
            help: "Google Drive, OneDrive and SharePoint files that name you: letters, contracts, bills. Only what the document asks of you or promises you is kept, such as a payment or a notice period.",
          },
          {
            key: "MEMRAIN_LOOPS_EXTRACT_DAYS", name: "How far back (days)", kind: "days", maxDays: 3650,
            help: "30 is the standard. 365 reads the last year, newest first, spread over several days by the daily limit. Old promises do not fill your list: they are kept aside, where Today's priorities can bring one back.",
          },
          {
            key: "MEMRAIN_LOOPS_FRESH_DAYS", name: "Keep on the list for (days)", kind: "days",
            help: "Work is often finished somewhere Memrain does not see, such as a phone call. So a promise with no date ahead leaves the list this many days after it was made. You can bring it back, and it returns when a newer conversation mentions it.",
          },
        ],
      }),
      feature("replies", {
        needs: [{ kind: "mailbox" }, daemons, { kind: "task", daemon: "loops_reply_judge", label: "Reply check" }],
        items: [{ key: "MEMRAIN_LOOPS_REPLY_JUDGE", name: "Reply check", gated: true, price: (c) => `Up to ${c("MEMRAIN_DAEMON_LOOPS_REPLY_JUDGE_MAX_USD_PER_DAY", "1")} a day` }],
        link: { href: "#notifications", label: "See what it set aside" },
      }),
    ],
  },
  {
    id: "ask",
    title: "Ask and search",
    intro: "How you and your AI apps find what is in Memrain.",
    features: [
      feature("chat", {
        stops: ["chat-share"],
        items: [{ key: "MEMRAIN_CHAT", gated: true, price: (c) => `Up to ${c("MEMRAIN_CHAT_ANSWER_MAX_USD", "0.02")} an answer` }],
      }),
      feature("chat-share", { needs: [needSetting("MEMRAIN_CHAT", "Ask")], items: [{ key: "MEMRAIN_CHAT_SHARE" }] }),
      feature("search-mode", {
        // The page writes this line from the level in use and the price of its model.
        items: [{ key: "MEMRAIN_SEARCH_MODE", kind: "level", price: () => "Basic costs next to nothing; Balanced and Thorough cost a little for each search" }],
      }),
    ],
  },
  {
    id: "knowledge",
    title: "Knowledge",
    intro: "What comes into Memrain, and what AI makes of it.",
    features: [
      feature("connectors", { stops: ["account-facts"], needs: [{ kind: "connector_key" }], items: [{ key: "MEMRAIN_CONNECTORS_ENABLED" }] }),
      feature("facts", { stops: ["account-facts"], items: [{ key: "MEMRAIN_FACTS_EXTRACTION", price: upTo("MEMRAIN_FACTS_WRITE_BUDGET_USD", "0.25", "a page") }] }),
      feature("account-facts", {
        needs: [{ kind: "limit" }, connectors, needSetting("MEMRAIN_FACTS_EXTRACTION", "Facts from conversations"),
          needSetting("MEMRAIN_WRITE_GATE_ROWS", "new facts held for your review", "new facts are not held for review", ["quarantine"]),
          // The outside-text gate caps the row gate for mail and chat rows: off or flag lowers quarantine (connectors-facts.ts).
          needSetting("MEMRAIN_WRITE_GATE_EXTERNAL", "text from outside held for your review", "text from outside is not held for review", ["quarantine", "reject"])],
        price: () => "Up to each account's own daily limit",
        link: { href: "#connections", label: "Choose accounts" },
        items: [],
      }),
      feature("people-pages", {
        link: { href: "#approvals/people", label: "Choose people" },
        items: [
          { key: "MEMRAIN_PEOPLE_SYNTH", name: "Pages about people", price: upTo("MEMRAIN_PEOPLE_SYNTH_DAILY_USD", "0.20", "a day") },
          { key: "MEMRAIN_PEOPLE_SYNTH_SOURCE", name: "Save them in", kind: "owner_source", help: "A source marked “Only you” under Rules. Without one, no page is written." },
        ],
      }),
      feature("contradictions", {
        link: { href: "#approvals/links", label: "See what it found" },
        items: [{ key: "MEMRAIN_EDGE_CONTRADICTIONS", name: "Contradictions to check", price: upTo("MEMRAIN_EDGE_CONTRADICTIONS_DAILY_USD", "0.25", "a day") }],
      }),
      feature("overnight", {
        starts: "MEMRAIN_REFLECTIONS",
        price: () => "Each part has its own limit",
        link: { href: "#approvals/night", label: "See what it wrote" },
        items: [
          { key: "MEMRAIN_OVERNIGHT", price: () => "Each part has its own limit" },
          { key: "MEMRAIN_REFLECTIONS", name: "Takeaways from recent conversations", price: upTo("MEMRAIN_REFLECTIONS_BUDGET_USD", "1.0", "a night"), about: "About $0.04",
            help: "Reads new conversations and writes down what is worth remembering from them, with the sources." },
          { key: "MEMRAIN_PATTERNS", name: "Recurring themes", price: upTo("MEMRAIN_PATTERNS_BUDGET_USD", "1.0", "a night"),
            help: "Writes a page when at least three conversations come back to the same theme. It reads the takeaways above, so it needs that part switched on." },
          { key: "MEMRAIN_DREAM_SYNTHESIS", name: "Topics and opinions", price: () => "Inside the daily limit",
            help: "Collects the topics that come up and the opinions and predictions people state. The parts that build on them say so." },
          { key: "MEMRAIN_DEEP_SYNTH", name: "Summaries of the main topics", price: upTo("MEMRAIN_DEEP_SYNTH_BUDGET_USD", "1.0", "a night"),
            help: "Writes one page for each topic that comes up most, and writes it again only when something new was saved about it. It needs Topics and opinions switched on. Text from connected accounts is left out." },
          { key: "MEMRAIN_DRIFT", name: "Outdated opinions", price: upTo("MEMRAIN_DRIFT_BUDGET_USD", "1.0", "a night"),
            help: "Checks the opinions people wrote on pages, and those Topics and opinions found in documents, against what was written since, each once. The Predictions page links to its last report." },
          { key: "MEMRAIN_PROBE_CONTRADICTIONS", name: "Statements that disagree", price: upTo("MEMRAIN_PROBE_CONTRADICTIONS_BUDGET_USD", "1.0", "a night"),
            help: "Compares what was saved about the same subject and notes the pairs that cannot both be true." },
          { key: "MEMRAIN_AUTO_THINK", name: "Answers to saved questions", price: upTo("MEMRAIN_AUTO_THINK_BUDGET_USD", "2.0", "a night"),
            help: "Answers the saved questions and writes an answer again only when something new was saved about it. Without any questions nothing happens." },
          { key: "MEMRAIN_ENRICH_THIN", name: "Expand short pages", price: upTo("MEMRAIN_ENRICH_THIN_BUDGET_USD", "1.0", "a night"),
            help: "Adds a section to a few very short pages, written from the pages linked to them. What the page already says stays as it is." },
        ],
      }),
      feature("page-kinds", { items: [] }),
      feature("conversation-timeline", {
        items: [{ key: "MEMRAIN_AUTO_CHRONICLE", price: upTo("MEMRAIN_CHRONICLE_WRITE_BUDGET_USD", "0.05", "a conversation") }],
      }),
      feature("agent", { items: [{ key: "MEMRAIN_AGENT_ENABLED", price: upTo("MEMRAIN_AGENT_MAX_USD", "0.25", "a report") }] }),
    ],
  },
  {
    id: "safety",
    title: "Safety and costs",
    intro: "Limits, approvals and warnings.",
    features: [
      feature("limit", { items: [{ key: LIMIT_KEY, kind: "amount" }] }),
      feature("alerts", {
        link: { href: "#notifications", label: "Choose where alerts go" },
        items: [
          { key: "MEMRAIN_ALERT_CONNECTOR_STALLED", name: "An account is no longer read" },
          { key: "MEMRAIN_ALERT_CLIENT_SECRET_ENDING", name: "An app's secret ends soon" },
          { key: "MEMRAIN_ALERT_JOBS_FAILING", name: "Background jobs keep failing" },
          { key: "MEMRAIN_ALERT_DISK_LOW", name: "Disk space runs low" },
          { key: "MEMRAIN_ALERT_FOLDER_STOPPED", name: "A folder on the server is no longer read" },
          { key: "MEMRAIN_ALERT_SOURCE_UNREAD", name: "A source nobody can read" },
          { key: "MEMRAIN_ALERT_TELEGRAM_WEBHOOK", name: "The Telegram bot receives nothing" },
          { key: "MEMRAIN_ALERT_WEBHOOK_FAILING", name: "VoiceNotes meetings no longer arrive" },
        ],
      }),
      feature("oauth-approval", { items: [{ key: "MEMRAIN_OAUTH_REQUIRE_LOGIN" }] }),
      feature("redaction", { items: [{ key: "MEMRAIN_OUTPUT_REDACTION" }] }),
    ],
  },
  {
    id: "running",
    title: "How it runs",
    intro: "The clock and the upkeep behind everything else.",
    features: [
      feature("daemons", { stops: ["digest", "priorities", "promises", "replies"], needs: [{ kind: "unpaused" }], items: [{ key: "MEMRAIN_DAEMONS" }] }),
      feature("local-time", {
        items: [
          { key: ZONE_KEY, name: "Memrain's time zone", kind: "timezone" },
          { key: QUIET_KEY, name: "Quiet hours", kind: "hours" },
        ],
      }),
      feature("cycle", { always: true, items: [{ key: "MEMRAIN_CYCLE" }] }),
      feature("embed-gaps", { items: [{ key: "MEMRAIN_EMBED_GAPS", price: () => "Only for text that was missed" }] }),
    ],
  },
];

/** The feature a `#features/<id>` page shows; null for an id no feature has. Two older features are parts of Search quality now, and their saved links open it. */
export function featureById(id: string | null): Feature | null {
  const now = id === "rerank" || id === "contextual" ? "search-mode" : id;
  return FEATURE_GROUPS.flatMap((g) => g.features).find((f) => f.id === now) ?? null;
}

/** The address of a feature's own page. */
export const featureHref = (id: FeatureId): string => buildHash({ name: "features", param: id });

/** The names of the features that stop with this one, for the question before it is switched off. */
export function stopsWith(f: Feature, settings: readonly SettingView[]): string[] {
  return (f.stops ?? []).flatMap((id) => {
    const other = featureById(id);
    const key = other?.items[0]?.key;
    const row = settings.find((s) => s.key === key);
    return other && row && isOn(row) ? [other.name] : [];
  });
}

/** The search ranking models by name, as the choice of the model calls them. */
export const RERANK_NAMES = { haiku: "Haiku (AI model)", bedrock: "Amazon Rerank" } as const;

export function rerankPrice(usdPer1000: number | null): string {
  return usdPer1000 === null ? "price unknown" : usdPer1000 === 0 ? "free" : `about $${usdPer1000.toFixed(2)} per 1000 searches`;
}

/** What sorting the results again costs: the model in use, with its own price. */
export function rerankCost(r: { settings: { provider: SettingView | null }; cost_per_1000: Record<"haiku" | "bedrock", number | null> }): string {
  const p = r.settings.provider;
  const id = p && chosen(p) === "bedrock" ? "bedrock" : "haiku";
  return `${RERANK_NAMES[id]}, ${rerankPrice(r.cost_per_1000[id])}`;
}

/** The Settings page opened on one row: its search narrowed to the key. */
export function advancedHref(key: string): string {
  return buildHash({ name: "settings", param: `q=${key}` });
}

/** A dollar amount as the owner reads it: $0.25, $1.00. */
export function usd(v: string): string {
  return `$${Number(v).toFixed(2)}`;
}

/** A cap's value in dollars: the effective setting, else its documented default, else the code default given. */
export function capReader(settings: readonly SettingView[]): Caps {
  return (key, fallback) => {
    const row = settings.find((s) => s.key === key);
    for (const v of [row ? nextValue(row) : null, row?.default, fallback]) {
      const t = (v ?? "").trim();
      if (t !== "" && Number.isFinite(Number(t)) && Number(t) >= 0) return usd(t);
    }
    return usd(fallback);
  };
}

/**
 * What a row holds once Memrain restarts: a saved value, or the default when a
 * reset waits for the restart; the running value otherwise. A switch flipped
 * here applies at that restart too, so every check reads this, not `value`.
 */
export function nextValue(s: SettingView): string | null {
  if (s.locked) return s.value ?? s.default;
  // A stored value that fails its rule is skipped at the restart.
  if (s.dbValue !== null && s.invalid === undefined) return s.dbValue;
  return s.pendingRestart ? s.default : s.value ?? s.default;
}

const DIGEST_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The time a time-of-day row holds after the next restart, as HH:MM; 07:00 (the documented default) otherwise. */
export function timeValue(s: SettingView): string {
  const v = (nextValue(s) ?? "").trim();
  return DIGEST_TIME_RE.test(v) ? v : "07:00";
}

/** A free-text row's value: what is stored, never the docs' description of an empty default. */
export function textValue(s: SettingView): string {
  return (s.locked ? s.value : s.dbValue ?? (s.pendingRestart ? null : s.value)) ?? "";
}

/** A day-count row's value after the next restart, as digits; the documented default when it holds no day count. */
export function daysValue(s: SettingView, max?: number): string {
  const v = (nextValue(s) ?? "").trim();
  if (validDays(v, max)) return v;
  const d = (s.default ?? "").replace(/`/g, "").trim();
  return validDays(d) ? d : "";
}

/** Whether a day-count draft can be saved: a whole number from 1 to `max`. */
export function validDays(v: string, max = 365): boolean {
  return /^\d{1,4}$/.test(v.trim()) && Number(v) >= 1 && Number(v) <= max;
}

/** Whether a time-of-day draft can be saved. */
export function validTime(v: string): boolean {
  return DIGEST_TIME_RE.test(v.trim());
}

function validZone(z: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: z });
    return z !== "";
  } catch {
    return false;
  }
}

/** The zone a time-zone row holds after the next restart: its own, else the brain's MEMRAIN_TIMEZONE, else Europe/Berlin. A default can be a note, not a zone. */
export function zoneValue(s: SettingView, settings: readonly SettingView[]): string {
  const brain = settings.find((x) => x.key === ZONE_KEY);
  return [s, brain].map((r) => (r ? (nextValue(r) ?? "").trim() : "")).find(validZone) ?? DEFAULT_ZONE;
}

/** Cities that browsers still list under their former spelling. */
const RENAMED: Readonly<Record<string, string>> = {
  "Asia/Calcutta": "Asia/Kolkata", "Asia/Katmandu": "Asia/Kathmandu", "Asia/Rangoon": "Asia/Yangon", "Asia/Saigon": "Asia/Ho_Chi_Minh", "Europe/Kiev": "Europe/Kyiv",
};
const todaysName = (z: string) => { const n = RENAMED[z]; return n && validZone(n) ? n : z; };

/** The zone this browser runs in. */
export const browserZone = () => todaysName(Intl.DateTimeFormat().resolvedOptions().timeZone);

/** Every IANA zone this browser knows, with `current` kept in the list even when the browser does not know it. */
export function zoneChoices(current: string): string[] {
  const known = ((Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("timeZone") ?? []).map(todaysName);
  return [...new Set([...known, "UTC", current])].filter((z) => z !== "").sort();
}

/** The zone a typed or picked text names ("new york", "Europe/Berlin"), or null. */
export function findZone(text: string, zones: readonly string[]): string | null {
  const t = text.trim().toLowerCase().replaceAll(" ", "_");
  if (t === "") return null;
  const exact = zones.find((z) => z.toLowerCase() === t);
  if (exact) return exact;
  const city = zones.filter((z) => z.toLowerCase().endsWith(`/${t}`));
  if (city.length === 1) return city[0]!;
  // A zone the browser knows but does not list ("Etc/GMT+5"): the server takes it too.
  return validZone(text.trim()) ? text.trim() : null;
}

export interface QuietHours { off: boolean; from: string; to: string }

/** The quiet hours a row holds; off keeps the default hours, when the nightly work then runs. */
export function quietHours(s: SettingView | undefined): QuietHours {
  const v = (s ? nextValue(s) ?? "" : "").trim().toLowerCase();
  const [from, to] = (validHours(v) ? v : DEFAULT_QUIET).split("-") as [string, string];
  return { off: v === "off", from, to };
}

const minuteOf = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

/** Whether `HH:MM-HH:MM` can be saved: two times of day at least an hour apart, past midnight allowed. */
export function validHours(v: string): boolean {
  const [from = "", to = "", more] = v.split("-");
  return more === undefined && validTime(from) && validTime(to) && (minuteOf(to) - minuteOf(from) + 1440) % 1440 >= 60;
}

/** What time it is in the brain's zone and when quiet hours start, in one line. */
export function quietLine(settings: readonly SettingView[], now: number): string {
  const row = settings.find((s) => s.key === ZONE_KEY);
  const own = row ? textValue(row).trim() : "";
  const zone = validZone(own) ? own : DEFAULT_ZONE;
  const clock = new Date(now).toLocaleTimeString("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit" });
  const place = zone.slice(zone.lastIndexOf("/") + 1).replaceAll("_", " ");
  const here = `It is ${clock} in ${place}${zone === own ? "" : " (no time zone chosen)"}.`;
  const q = quietHours(settings.find((s) => s.key === QUIET_KEY));
  if (q.off) return `${here} Nothing pauses; the nightly steps run between ${q.from} and ${q.to}.`;
  const [at, from, to] = [minuteOf(clock), minuteOf(q.from), minuteOf(q.to)];
  const inside = from < to ? at >= from && at < to : at >= from || at < to;
  if (inside) return `${here} Quiet hours are on until ${q.to}.`;
  return `${here} Quiet hours start ${at < from ? "today" : "tomorrow"} at ${q.from}.`;
}

/** The daily limit after the next restart, as dollars; null when there is none (blank, malformed or negative is off). */
export function dailyLimit(settings: readonly SettingView[]): number | null {
  const row = settings.find((s) => s.key === LIMIT_KEY);
  const v = (row ? nextValue(row) ?? "" : "").trim();
  const n = Number(v);
  return v !== "" && Number.isFinite(n) && n >= 0 ? n : null;
}

/** Whether a switch is on after the next restart. */
export function isOn(s: SettingView): boolean {
  return stateText({ ...s, value: nextValue(s) }).tone === "on";
}

/** How many of a card's switches are on: "3 of 6". */
export const countOn = (rows: readonly SettingView[]): string => `${rows.filter(isOn).length} of ${rows.length}`;

/** The value a choice row holds after the next restart. */
export function chosen(s: SettingView): string {
  return (nextValue(s) ?? "").trim().toLowerCase();
}

/** Whether a value costs money: a paid key, except search mode's free choice. */
export function paidValue(s: SettingView, value: string): boolean {
  if (!s.paid) return false;
  if (s.key === "MEMRAIN_SEARCH_MODE") return value !== "conservative";
  return value !== "0";
}

/** Why the switch cannot be flipped here; null when it can. */
export function switchBlock(s: SettingView, to: string, limit: number | null): "locked" | "guard" | "limit" | null {
  const mode = editMode(s);
  if (mode === "none") return "locked";
  if (mode === "host" || mode === "choice") return s.guardAllowed?.includes(to) && to !== chosen(s) ? null : "guard";
  if (limit === null && paidValue(s, to)) return "limit";
  return null;
}

export interface NeedsContext {
  settings: readonly SettingView[];
  connectors: ConnectorsReport | null;
  daemons: DaemonsReport | null;
}

/**
 * The owner's own connected accounts on the page read; members' accounts are not this page's business.
 * shortcut: one page (the owner's accounts come first); an owner with more accounts than a page holds needs the server's own count.
 */
export function ownAccounts(r: ConnectorsReport) {
  return r.accounts.filter((a) => a.member_id === null);
}

/** The button beside a missing need that puts it right here. */
export type Fix = { label: string } & (
  | { kind: "setting"; key: string }
  /** `daemon` is "all" for the pause of every task. */
  | { kind: "task"; action: "enable" | "resume"; daemon: string }
);

/**
 * A missing need in words: `text` is what must be there ("background tasks on"), `state` what a switched-on feature waits
 * for ("background tasks are off"). Put right by `fix`, or on the page `href` names.
 */
export interface Missing { text: string; state: string; href: string | null; fix: Fix | null }

/** What a card still needs, leaving out anything a report that failed to load cannot tell. */
export function missingNeeds(f: Feature, ctx: NeedsContext): Missing[] {
  const out: Missing[] = [];
  const add = (m: Missing) => { if (!out.some((x) => x.text === m.text)) out.push(m); };
  for (const n of f.needs ?? []) {
    if (n.kind === "setting") {
      const s = ctx.settings.find((x) => x.key === n.key);
      if (s && (n.values ? !n.values.includes(chosen(s)) : !isOn(s))) {
        const here = !n.values && switchBlock(s, "1", dailyLimit(ctx.settings)) === null;
        add({
          text: n.values ? n.label : `${n.label} on`, state: n.off, href: here ? null : advancedHref(n.key),
          fix: here ? { kind: "setting", key: n.key, label: `Turn on ${n.label}` } : null,
        });
      }
    }
    if (n.kind === "connector_key" && ctx.connectors && ctx.connectors.kek_id === null) {
      add({ text: "a key on the server that protects account sign-ins", state: "the server has no key that protects account sign-ins; whoever runs it can add one", href: "#connections", fix: null });
    }
    if (n.kind === "mailbox" && ctx.connectors) {
      const mail = new Set(ctx.connectors.providers.flatMap((p) => Object.entries(p.service_kinds).filter(([, k]) => k.includes("mailbox")).map(([svc]) => svc)));
      if (!ownAccounts(ctx.connectors).some((a) => a.status !== "revoked" && a.services.some((svc) => mail.has(svc)))) {
        add({ text: "a mailbox connected", state: "no mailbox is connected", href: "#connections", fix: null });
      }
    }
    if ((n.kind === "task" || n.kind === "unpaused") && ctx.daemons?.paused_all) {
      add({ text: "background tasks resumed", state: "background tasks are paused", href: null, fix: { kind: "task", action: "resume", daemon: "all", label: "Resume all background tasks" } });
    } else if (n.kind === "task" && ctx.daemons) {
      const d = ctx.daemons.daemons.find((x) => x.name === n.daemon);
      if (d && (!d.enabled || d.env_disabled)) {
        // Switched off in the server's own configuration: nothing here turns it on.
        add({
          text: `the “${n.label}” task on`, state: `the “${n.label}” task is off${d.env_disabled ? " on the server" : ""}`, href: d.env_disabled ? "#autonomy" : null,
          fix: d.env_disabled ? null : { kind: "task", action: "enable", daemon: n.daemon, label: `Turn on the “${n.label}” task` },
        });
      } else if (d?.paused) {
        add({ text: `the “${n.label}” task resumed`, state: `the “${n.label}” task is paused`, href: null, fix: { kind: "task", action: "resume", daemon: n.daemon, label: `Resume the “${n.label}” task` } });
      }
    }
  }
  return out;
}

/** Whether the feature's own on-and-off switch is on; a choice, an amount and what is always on are not one. */
export function switchedOn(f: Feature, item: FeatureItem, s: SettingView): boolean {
  return !item.kind && !f.always && isOn(s);
}

/** A feature with a main switch over its parts: what is chosen, whether any of it runs, and what switching on would start. */
export function partsOf(f: Feature, settings: readonly SettingView[]): { on: boolean; stopped: boolean; start: FeatureItem[] } {
  const row = (key: string) => settings.find((s) => s.key === key);
  const main = row(f.items[0]!.key);
  const stopped = main !== undefined && !isOn(main);
  const picked = f.items.slice(1).filter((i) => { const s = row(i.key); return s !== undefined && isOn(s); });
  return { on: !stopped && picked.length > 0, stopped, start: picked.length > 0 ? picked : f.items.filter((i) => i.key === f.starts) };
}

/** Whether something missing keeps the feature from working even when it is on. A daily limit counts only where nothing works without one. */
export function isHeld(f: Feature, ctx: NeedsContext): boolean {
  const needsLimit = f.items[0]?.gated === true || Boolean(f.needs?.some((n) => n.kind === "limit"));
  return missingNeeds(f, ctx).length > 0 || (needsLimit && dailyLimit(ctx.settings) === null);
}
