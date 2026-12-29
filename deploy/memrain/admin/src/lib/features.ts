// The Features page's registry: each card is a plain name over one or more
// Settings keys, so a switch here saves exactly what the Settings row saves.
// Costs come from docs/CONFIGURATION.md's cost column and the cap settings it
// names, read live from GET /admin/api/settings. Every card serves one person.
// No DOM, so the root test runner can load it.
import { buildHash } from "./route.ts";
import { editMode, stateText, type SettingView } from "./settings.ts";
import type { ConnectorsReport, DaemonsReport, TelegramReport } from "./automation.ts";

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
  /** A switch that must be on, or a setting that must hold one of `values`. */
  | { kind: "setting"; key: string; label: string; values?: readonly string[] }
  | { kind: "connector_key" }
  | { kind: "telegram" }
  | { kind: "mailbox" }
  | { kind: "task"; daemon: string; label: string };

type Caps = (key: string, fallback: string) => string;

export interface FeatureItem {
  key: string;
  /** Only on a card with several switches. */
  name?: string;
  /**
   * "amount": the daily limit; "choice": one of `choices`; "time": a time of day (HH:MM); "timezone": an IANA zone;
   * "hours": a window of the day (HH:MM-HH:MM) or off;
   * "text": free text; "days": a whole number of days from 1 to `maxDays` (365).
   */
  kind?: "amount" | "choice" | "time" | "timezone" | "hours" | "text" | "days";
  maxDays?: number;
  /** A short help behind the item's own (i) icon. */
  help?: string;
  /** The empty field's placeholder, for a "text" item. */
  placeholder?: string;
  choices?: readonly { value: string; label: string }[];
  /** The cost line when the docs mark the key as paid; a free key reads "Free". */
  cost?: (caps: Caps) => string;
  /** Refuses every paid call while no daily limit is set (a `requiresBrainCap` path: chat, background tasks). */
  gated?: boolean;
}

export interface Feature {
  id: string;
  name: string;
  purpose: string;
  /** The longer help behind the (i) icon. */
  help: string;
  needs?: readonly Need[];
  items: readonly FeatureItem[];
  /** A card-level cost line, for a card whose switches carry their own. */
  cost?: (caps: Caps) => string;
  /** Work that always runs: the card says so and has no switch. */
  always?: boolean;
  /** A card with no switch here: it opens the page that holds them. */
  link?: { href: string; label: string };
}

export interface FeatureGroup { id: string; title: string; features: readonly Feature[] }

const needSetting = (key: string, label: string, values?: readonly string[]): Need => (values ? { kind: "setting", key, label, values } : { kind: "setting", key, label });
const daemons = needSetting("MEMRAIN_DAEMONS", "background tasks");
const connectors = needSetting("MEMRAIN_CONNECTORS_ENABLED", "connected accounts");
const sonnet = (key: string, fallback: string, per: string) => (c: Caps) => `Sonnet, up to ${c(key, fallback)} ${per}`;

export const FEATURE_GROUPS: readonly FeatureGroup[] = [
  {
    id: "basics",
    title: "Basics",
    features: [
      {
        id: "limit", name: "Daily spending limit", purpose: "The most Memrain may spend on AI in a day, for every paid feature together.",
        help: "Set, it limits all paid calls together. Unset, Ask and the paid background tasks refuse to run, and this page lets no other paid feature be switched on. 0 refuses every paid call.",
        items: [{ key: LIMIT_KEY, kind: "amount" }],
      },
      {
        id: "connectors", name: "Connected accounts", purpose: "Reads your mail, calendar and drive into memory.",
        help: "The one switch for connected accounts: connecting, syncing and the accounts list. Each account still has its own sync switch.",
        needs: [{ kind: "connector_key" }],
        items: [{ key: "MEMRAIN_CONNECTORS_ENABLED" }],
      },
      {
        id: "daemons", name: "Background tasks", purpose: "Keeps accounts syncing and alerts going after the first connect.",
        help: "Starts the scheduler that runs each background task on its timetable. Pause or turn single tasks on and off under Background tasks.",
        items: [{ key: "MEMRAIN_DAEMONS" }],
      },
      {
        id: "cycle", name: "Regular upkeep", purpose: "Tidies the brain a few times a day, on its own.", always: true,
        help: "Part of how Memrain works, so there is no switch for it here. The steps that cost money are off until you turn them on under Overnight thinking.",
        items: [{ key: "MEMRAIN_CYCLE" }],
      },
      {
        id: "embed-gaps", name: "Repair missed text", purpose: "Makes text saved during an outage findable by meaning.",
        help: "A step of the regular upkeep that prepares text for search when that failed the first time, after an outage or a refused call.",
        items: [{ key: "MEMRAIN_EMBED_GAPS", cost: () => "Paid only for text that was missed" }],
      },
      {
        id: "alerts", name: "Health alerts", purpose: "Warns you when something stops working.",
        help: "Each alert opens a notification and sends it to the channels chosen under Notifications.",
        link: { href: "#notifications", label: "Choose where alerts go" },
        items: [
          { key: "MEMRAIN_ALERT_CONNECTOR_STALLED", name: "An account stops syncing" },
          { key: "MEMRAIN_ALERT_CLIENT_SECRET_ENDING", name: "An app's secret ends soon" },
          { key: "MEMRAIN_ALERT_JOBS_FAILING", name: "Background jobs keep failing" },
          { key: "MEMRAIN_ALERT_DISK_LOW", name: "Disk space runs low" },
          { key: "MEMRAIN_ALERT_SOURCE_UNREAD", name: "A source nobody can read" },
          { key: "MEMRAIN_ALERT_TELEGRAM_WEBHOOK", name: "The Telegram bot stops receiving" },
          { key: "MEMRAIN_ALERT_WEBHOOK_FAILING", name: "Voice notes stop arriving" },
        ],
      },
      {
        id: "oauth-approval", name: "Approve new app sign-ins", purpose: "An app that signs in waits until you approve it.",
        help: "Every new sign-in by an AI app needs your approval in this admin. Apps already signed in keep working. A security guard: it can be turned on here, and only off on the server.",
        items: [{ key: "MEMRAIN_OAUTH_REQUIRE_LOGIN" }],
      },
      {
        id: "redaction", name: "Hide secrets in answers", purpose: "Passwords and keys found in your notes are blanked out before an app sees them.",
        help: "Your saved text stays as it is; only what an app reads is blanked. A security guard: it can be turned on here, and only off on the server.",
        items: [{ key: "MEMRAIN_OUTPUT_REDACTION" }],
      },
    ],
  },
  {
    id: "ask",
    title: "Ask and search",
    features: [
      {
        id: "chat", name: "Ask", purpose: "Ask questions about everything Memrain holds and get answers with sources.",
        help: "One AI answer per question, from your whole brain, with numbered sources. The model changes nothing.",
        items: [{ key: "MEMRAIN_CHAT", gated: true, cost: (c) => `Up to ${c("MEMRAIN_CHAT_ANSWER_MAX_USD", "0.02")} an answer` }],
      },
      {
        id: "chat-share", name: "Share an answer by link", purpose: "Send one Ask answer to someone as a password link.",
        help: "The link shows the answer and the titles of its sources, never a page, and works for 7 days. Five wrong passwords lock it for 15 minutes.",
        needs: [needSetting("MEMRAIN_CHAT", "Ask")],
        items: [{ key: "MEMRAIN_CHAT_SHARE" }],
      },
      {
        id: "rerank", name: "Better search order", purpose: "A second look puts the best matches first.",
        help: "A model puts the top search results in a better order. Choose which model on the Search page, under Search result ranking.",
        // The page writes this line from the model in use and its price (rerankCost).
        items: [{ key: "MEMRAIN_RERANK", cost: () => "Costs a little per search" }],
      },
      {
        id: "search-mode", name: "Search mode", purpose: "How much work each search does.",
        help: "Conservative runs no optional step. Balanced also puts the results in a better order. Thorough also rewrites the question.",
        items: [{
          key: "MEMRAIN_SEARCH_MODE", kind: "choice",
          choices: [{ value: "conservative", label: "Conservative" }, { value: "balanced", label: "Balanced" }, { value: "tokenmax", label: "Thorough" }],
          cost: () => "Free when Conservative; Balanced and Thorough ask an AI model on searches",
        }],
      },
      {
        id: "contextual", name: "Context notes for search", purpose: "Each passage gets a short note on where it fits.",
        help: "A cheap model writes a line placing each passage in its document before it is indexed, on every page saved from then on. Older text needs a contextual reindex on the server.",
        items: [{ key: "MEMRAIN_CONTEXTUAL_LLM", cost: (c) => `Haiku on every page saved, up to ${c("MEMRAIN_CONTEXTUAL_LLM_BUDGET_USD", "5.0")} each, or for a whole reindex` }],
      },
    ],
  },
  {
    id: "mail",
    title: "Mail and messages",
    features: [
      {
        id: "digest", name: "Morning digest", purpose: "Today's events, open promises and replies owed, every morning on Telegram, Slack, Teams, Google Chat or email.",
        help: "One message a morning, wherever you choose under Send to: today's calendar, open promises and what waits on you. "
          + "A day with nothing in it gets a short \"Nothing waits for you\" message. "
          + "It lists at most 7 items. On Telegram each has Done, No need and Later (back in a week) buttons, with Undo after a press, "
          + "and you can answer in plain words: \"2 and 3 are done\" or \"2 in two weeks\". "
          + "A promise nobody followed up is asked about once (\"Still open?\") before it is set aside. "
          + "In Slack, Teams, Google Chat and email each item links to its page here, which asks you to sign in and has the same buttons. "
          + "It goes out at the time and in the time zone set here. Send /digest off in your Telegram chat to stop it, /digest on to start it again.",
        items: [
          { key: "MEMRAIN_DIGEST", name: "Send it" },
          { key: "MEMRAIN_DIGEST_TIME", name: "Time", kind: "time" },
          { key: "MEMRAIN_DIGEST_TIMEZONE", name: "Time zone", kind: "timezone" },
        ],
      },
      {
        id: "advice", name: "What to do first", purpose: "Memrain picks up to three things that matter most today and puts them on top of the morning digest, each with a first step.",
        help: "An hour before the digest an AI model reads what you promised or have to decide, up to a year back and even when it was set aside, what waits on you, and your calendar for the next three weeks. "
          + "It picks at most three things, looks in your later notes, mail and conversations whether they are already done, and says what to do and why today. "
          + "When nothing shows whether an old promise was kept, it asks you. Before a meeting it reminds you what you promised those people, or they promised you. "
          + "It names a thing again the next days until you answer: Done, No need or Later under the digest. After five days without an answer it rests for a month. "
          + "It reads only your own space and never pages kept away from AI. It changes nothing but putting a promise back on your list. "
          + "Once it is on you can leave it out of your digest and choose its language below.",
        needs: [needSetting("MEMRAIN_DIGEST", "Morning digest"), daemons, { kind: "task", daemon: "digest", label: "Morning digest" }, { kind: "task", daemon: "digest_advice", label: "What to do first" }],
        items: [{ key: "MEMRAIN_DIGEST_ADVICE", gated: true, cost: (c) => `Sonnet, about $0.10 a day, up to ${c("MEMRAIN_DAEMON_DIGEST_ADVICE_MAX_USD_PER_DAY", "1")} a day` }],
      },
      {
        id: "local-time", name: "Time and quiet hours", purpose: "The clock Memrain lives by, and the hours when it leaves your accounts alone.",
        help: "During quiet hours accounts do not sync and heavy background work waits. The nightly steps, such as Overnight thinking, run in the same hours, once a night. "
          + "Off ends only the waiting: the nightly steps still run between 06:00 and 08:00. "
          + "The time zone also decides what \"today\" means in answers, which day a timeline entry gets, and when the morning digest goes out, unless the digest has its own. "
          + "With no time zone chosen, quiet hours and the digest use Berlin time and dates use UTC. "
          + "Changing either one can repeat or skip one night's work. Spending limits always count days in UTC.",
        items: [
          { key: ZONE_KEY, name: "Memrain's time zone", kind: "timezone" },
          { key: QUIET_KEY, name: "Quiet hours", kind: "hours" },
        ],
      },
      {
        id: "reply-judge", name: "Close what needs no answer", purpose: "Notices, forwarded FYIs, cold pitches and mail you already answered leave your list and the morning digest.",
        help: "A cheap model looks at each reply, invitation, promise and decision Memrain thinks waits on you, together with what your brain knows about the person: what you wrote to them later in other mail or chats, earlier items with them and how you ended those, their person page, and later notes and meetings that name them. It closes what does not need you and keeps a short reason. The digest then lists only what does, and counts what is not checked yet. Each closed item keeps its reason, and a newer message from the person brings it back for a fresh look. See and bring back anything it set aside under Activity → Notifications, in What Memrain set aside.",
        needs: [{ kind: "mailbox" }, daemons, { kind: "task", daemon: "loops_reply_judge", label: "Close what needs no answer" }],
        link: { href: "#notifications", label: "See what it set aside" },
        items: [{ key: "MEMRAIN_LOOPS_REPLY_JUDGE", name: "Set them aside", gated: true, cost: (c) => `Haiku, up to ${c("MEMRAIN_DAEMON_LOOPS_REPLY_JUDGE_MAX_USD_PER_DAY", "1")} a day` }],
      },
      {
        id: "conversation-loops", name: "Promises and to-dos from conversations",
        purpose: "Finds what you promised, what others promised you and decisions left to you, in mail, meetings, voice notes, chats, your own notes and documents.",
        help: "A cheap model reads each new or changed conversation once, as far back as you set below: mail threads, meeting transcripts, "
          + "your voice notes and the notes you send to your Telegram bot, and chat days. Any language is read; the free check of new mail knows only English, German and Russian. It keeps an item only with the exact sentence it rests on, "
          + "and only when it was said by the right person: a promise of yours must be something you said or were given by name, "
          + "a promise to you something someone else said. Due dates such as 'by Friday' count from the day of the conversation. "
          + "When a later version of the conversation no longer has an item, it is closed. Pages kept away from AI and muted people or threads are never read. "
          + "Mail from shops, banks, delivery services and other automated senders adds no promises to you and no decisions. "
          + "They show in your morning digest, beside replies owed; "
          + "what Memrain decides needs nothing from you is listed under Activity → Notifications, in What Memrain set aside. "
          + "Choose below which kinds of conversations it reads.",
        needs: [daemons, { kind: "task", daemon: "loops_extract", label: "Promises and to-dos from conversations" }],
        link: { href: "#notifications", label: "See what was set aside" },
        items: [
          { key: "MEMRAIN_LOOPS_EXTRACT", name: "Find them", gated: true, cost: (c) => `Haiku, and Sonnet to find your voice in a recording, up to ${c("MEMRAIN_DAEMON_LOOPS_EXTRACT_MAX_USD_PER_DAY", "0.50")} a day` },
          { key: "MEMRAIN_LOOPS_EXTRACT_MAIL", name: "Mail" },
          { key: "MEMRAIN_LOOPS_EXTRACT_MEETINGS", name: "Meetings" },
          { key: "MEMRAIN_LOOPS_EXTRACT_VOICE", name: "Voice notes and Telegram notes" },
          { key: "MEMRAIN_LOOPS_EXTRACT_CHATS", name: "Chats" },
          {
            key: "MEMRAIN_LOOPS_EXTRACT_NOTES", name: "Your notes and AI chats",
            help: "Notes you or your own assistants wrote, and the chats with an AI assistant that Memrain knows you typed. A note somebody else wrote is never read. "
              + "Only what has a date ahead goes on your list; the rest is kept under What Memrain set aside, where What to do first can pick it up. "
              + "A line you tick off or delete is closed. About $0.20 for 100 notes; a note is read again at most once a day after you change it.",
          },
          {
            key: "MEMRAIN_LOOPS_EXTRACT_FILES", name: "Documents",
            help: "Google Drive, OneDrive and SharePoint: letters, contracts, bills and sheets that name you. Finding them is free; reading one costs about $0.001. "
              + "Kept is only what the document asks of you or promises you, such as a payment, a notice period or an answer. "
              + "Only what has a date ahead goes on your list.",
          },
          {
            key: "MEMRAIN_LOOPS_EXTRACT_DAYS", name: "How far back (days)", kind: "days", maxDays: 3650,
            help: "30 days unless you set more; 365 reads the whole last year. The newest are read first, and the daily limit spreads a long history over several days. "
              + "Reading costs about $4 for 100 recordings, once. Mail older than 30 days is read only when you wrote in the thread. "
              + "Old promises do not flood your list: they are kept under What Memrain set aside, and What to do first can bring back one that still matters.",
          },
          {
            key: "MEMRAIN_LOOPS_FRESH_DAYS", name: "Keep promises for (days)", kind: "days",
            help: "Work promised in a meeting or voice note is often followed up somewhere Memrain does not see, such as a client's chat or a call. "
              + "So a promise or to-do stays on your list only this many days after the conversation it came from, unless its due date is still ahead. "
              + "Older ones are set aside and listed under Activity → Notifications, in What Memrain set aside, where Bring back puts one on your list again. "
              + "When a newer version of the conversation mentions it again, it counts from that day.",
          },
          {
            key: "MEMRAIN_OWNER_NAMES", name: "Names people call you", kind: "text", placeholder: "Nickname, short name, your name in another script",
            help: "The names people use for you in your conversations, separated by commas: a nickname, a short form, "
              + "your name spelled in another script, an account handle older recordings show as your speaker label. "
              + "Your display name and your own person page are already known. "
              + "A voice note that labels its speakers \"Speaker 1\", \"Speaker 2\" counts a speaker as you only when someone "
              + "calls you by one of your names next to that speaker's turns, so a promise of yours is not missed when people use a name Memrain does not know yet.",
          },
        ],
      },
      {
        id: "account-facts", name: "Facts from an account's mail, chats and documents", purpose: "Pulls names, dates and decisions out of one account's messages or files.",
        help: "Switched on per account, each with its own daily limit, on the account's row on Sources, under Manage. The facts are held for your review first.",
        needs: [{ kind: "limit" }, connectors, needSetting("MEMRAIN_FACTS_EXTRACTION", "facts from conversations"),
          needSetting("MEMRAIN_WRITE_GATE_ROWS", "new facts held for your review", ["quarantine"]),
          // The outside-text gate caps the row gate for mail and chat rows: off or flag lowers quarantine (connectors-facts.ts).
          needSetting("MEMRAIN_WRITE_GATE_EXTERNAL", "text from outside held for your review", ["quarantine", "reject"])],
        cost: () => "Haiku, up to each account's own daily limit",
        link: { href: "#connections", label: "Choose accounts" },
        items: [],
      },
    ],
  },
  {
    id: "thinking",
    title: "Extra AI work",
    features: [
      {
        id: "facts", name: "Facts from conversations", purpose: "Turns saved conversations into facts you can search.",
        help: "A model reads each saved conversation page and stores the facts in it. A page can opt out with facts_extraction: false.",
        items: [{ key: "MEMRAIN_FACTS_EXTRACTION", cost: sonnet("MEMRAIN_FACTS_WRITE_BUDGET_USD", "0.25", "a page") }],
      },
      {
        id: "overnight", name: "Overnight thinking", purpose: "Steps of the regular upkeep that write new pages from what you have.",
        help: "Each step spends at most its own limit per run, inside the daily limit when one is set. The timeline step runs when a conversation page is saved; the others run with the maintenance cycle (every 6 hours on a standard install).",
        cost: () => "Sonnet; each step has its own limit",
        items: [
          { key: "MEMRAIN_DEEP_SYNTH", name: "Think through top topics", cost: sonnet("MEMRAIN_DEEP_SYNTH_BUDGET_USD", "1.0", "a run") },
          { key: "MEMRAIN_REFLECTIONS", name: "Reflect on recent conversations", cost: sonnet("MEMRAIN_REFLECTIONS_BUDGET_USD", "1.0", "a run") },
          { key: "MEMRAIN_PATTERNS", name: "Find recurring themes", cost: sonnet("MEMRAIN_PATTERNS_BUDGET_USD", "1.0", "a run") },
          { key: "MEMRAIN_DRIFT", name: "Check views against newer text", cost: sonnet("MEMRAIN_DRIFT_BUDGET_USD", "1.0", "a run") },
          { key: "MEMRAIN_ENRICH_THIN", name: "Expand short pages", cost: sonnet("MEMRAIN_ENRICH_THIN_BUDGET_USD", "1.0", "a run") },
          { key: "MEMRAIN_AUTO_THINK", name: "Answer your standing questions", cost: sonnet("MEMRAIN_AUTO_THINK_BUDGET_USD", "2.0", "a run") },
          { key: "MEMRAIN_AUTO_CHRONICLE", name: "Build the timeline from conversations", cost: sonnet("MEMRAIN_CHRONICLE_WRITE_BUDGET_USD", "0.05", "a page") },
        ],
      },
      {
        id: "people-pages", name: "Pages about people", purpose: "Writes a private page about someone your mail and chats name, once you say yes.",
        help: "Memrain lists people named in two or more of your own mails or chats who have no page. You choose on Approvals; the regular upkeep then writes each page from those messages. "
          + "The pages go into one source that only you read: write its name here.",
        link: { href: "#approvals/people", label: "Choose people" },
        items: [
          { key: "MEMRAIN_PEOPLE_SYNTH", name: "Write them", cost: sonnet("MEMRAIN_PEOPLE_SYNTH_DAILY_USD", "0.20", "a day") },
          { key: "MEMRAIN_PEOPLE_SYNTH_SOURCE", name: "Save them in", kind: "text", placeholder: "A source only you read" },
        ],
      },
      {
        id: "links-disagree", name: "Links that disagree", purpose: "Finds links that cannot both be true, such as two employers at once.",
        help: "A cheap model reads the work and place links of a page that has two or more. What it finds waits on Approvals; nothing is changed for you.",
        link: { href: "#approvals/links", label: "See what it found" },
        items: [{ key: "MEMRAIN_EDGE_CONTRADICTIONS", name: "Look for them", cost: (c) => `Haiku, up to ${c("MEMRAIN_EDGE_CONTRADICTIONS_DAILY_USD", "0.25")} a day` }],
      },
      {
        id: "agent", name: "Research agent", purpose: "A read-only agent that researches a question across your brain.",
        help: "Whoever runs the server starts each task there. It only reads your brain and changes nothing.",
        items: [{ key: "MEMRAIN_AGENT_ENABLED", cost: sonnet("MEMRAIN_AGENT_MAX_USD", "0.25", "a job") }],
      },
    ],
  },
];

/** The search ranking models by name, as the card on Search calls them. */
export const RERANK_NAMES = { haiku: "Haiku (AI model)", bedrock: "Amazon Rerank" } as const;

export function rerankPrice(usdPer1000: number | null): string {
  return usdPer1000 === null ? "price unknown" : usdPer1000 === 0 ? "free" : `about $${usdPer1000.toFixed(2)} per 1000 searches`;
}

/** Better search order's cost line: the model the switch uses, with its own price. */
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
  if (s.dbValue !== null) return s.dbValue;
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
  telegram: TelegramReport | null;
  daemons: DaemonsReport | null;
}

/**
 * The owner's own connected accounts on the page read; members' accounts are not this page's business.
 * shortcut: one page (the owner's accounts come first); an owner with more accounts than a page holds needs the server's own count.
 */
export function ownAccounts(r: ConnectorsReport) {
  return r.accounts.filter((a) => a.member_id === null);
}

/** A missing need in words, with where to fix it. */
export interface Missing { text: string; href: string | null }

/** What a card still needs, leaving out anything a report that failed to load cannot tell. */
export function missingNeeds(f: Feature, ctx: NeedsContext): Missing[] {
  const out: Missing[] = [];
  for (const n of f.needs ?? []) {
    if (n.kind === "setting") {
      const s = ctx.settings.find((x) => x.key === n.key);
      if (s && (n.values ? !n.values.includes(chosen(s)) : !isOn(s))) {
        out.push({ text: n.values ? n.label : `${n.label} on`, href: n.values ? advancedHref(n.key) : null });
      }
    }
    if (n.kind === "connector_key" && ctx.connectors && ctx.connectors.kek_id === null) {
      out.push({ text: "a key on the server that protects account sign-ins", href: "#connections" });
    }
    if (n.kind === "mailbox" && ctx.connectors) {
      const mail = new Set(ctx.connectors.providers.flatMap((p) => Object.entries(p.service_kinds).filter(([, k]) => k.includes("mailbox")).map(([svc]) => svc)));
      if (!ownAccounts(ctx.connectors).some((a) => a.status !== "revoked" && a.services.some((svc) => mail.has(svc)))) {
        out.push({ text: "a mailbox connected", href: "#connections" });
      }
    }
    if (n.kind === "telegram" && ctx.telegram) {
      const linked = ctx.telegram.bot.connected && ctx.telegram.chats.some((c) => c.state === "approved" && c.member_id === null);
      if (!linked) out.push({ text: "Telegram linked to your chat", href: "#connections" });
    }
    if (n.kind === "task" && ctx.daemons) {
      const d = ctx.daemons.daemons.find((x) => x.name === n.daemon);
      if (ctx.daemons.paused_all) out.push({ text: "background tasks resumed", href: "#autonomy" });
      else if (d && (!d.enabled || d.env_disabled)) out.push({ text: `the “${n.label}” task on`, href: "#autonomy" });
      else if (d?.paused) out.push({ text: `the “${n.label}” task resumed`, href: "#autonomy" });
    }
  }
  return out;
}
