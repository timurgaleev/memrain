// A stand-in for the admin routes behind the Connections, Autonomy and
// Approvals pages. Each check sets `automation.state` to the scenario it
// needs; every POST lands in `automation.posts` for the check to assert on.

import { bringBackHeld, heldAnswer, heldListed, settleHeld, type HeldFake } from "./held-fake.ts";
import type { WebhookStatusView } from "../src/lib/automation.ts";

interface Account {
  id: string;
  source_id: string;
  provider: string;
  services: string[];
  account_label: string;
  member_id: string | null;
  owner_name: string | null;
  status: string;
  status_reason: string | null;
  enabled: boolean;
  spend_cap_usd_daily: number;
  item_cap_daily: number;
  last_success_at: string | null;
  held_items: number;
  held_deletes: number;
  held?: HeldFake;
  notices: Array<{ kind: string; detail: string; created_at: string }>;
  credential: { scopes: string[]; expires_at: string | null; granted_at: string } | null;
  last_run: Record<string, unknown> | null;
  needs_reconnect: boolean;
  grant_expiry: { granted_at: string; expires_at: string; days: number; state: string; due_soon: boolean } | null;
  mail_tiers?: "record" | "none";
  history_days?: number;
  history_since?: string | null;
  contacts_confirmed?: boolean;
}

export interface MemberAccount {
  id: string;
  provider: string;
  services: string[];
  label: string;
  status: string;
  enabled: boolean;
  admin_disabled: boolean;
  last_success_at: string | null;
  spend_cap_usd_daily: number;
  item_cap_daily: number;
  history_days?: number;
  history_since?: string | null;
}

type WithHistory = Pick<Account, "services" | "history_days" | "history_since">;
/** The "How far back" answer: Gmail in days and countable, every other service from a date and up to its daily limit. */
function historyOf(a: WithHistory): Record<string, unknown> {
  const gmail = a.services.includes("gmail");
  const days = a.history_days ?? 90;
  const since = a.history_since ?? new Date(Date.now() - days * 86_400_000).toISOString();
  return {
    kind: a.services.some((s) => /mail/.test(s)) ? "mail" : a.services.some((s) => /calendar/.test(s)) ? "calendar" : "chat", limit: null, counted: gmail, items_per_day: 2000,
    revision: "rev-now", choices: [90, 365, 1095, 3650], since, days: gmail ? days : null, keep_days: 180, reached: "2026-08-18T00:00:00Z", loading: false, fixed: false,
  };
}
function setHistory(a: WithHistory, days: number): void {
  if (a.services.includes("gmail")) a.history_days = days;
  else a.history_since = new Date(Date.now() - days * 86_400_000).toISOString();
}

/** A member's account as /app lists it. */
export function memberAccount(over: Partial<MemberAccount> = {}): MemberAccount {
  return {
    id: "7a2d2f5e-4b3c-4d6e-9f0a-1b2c3d4e5f60", provider: "google", services: ["gmail"], label: "erin@example.test", status: "active",
    enabled: true, admin_disabled: false, last_success_at: "2026-11-09T11:00:00Z", spend_cap_usd_daily: 0.3, item_cap_daily: 5000, ...over,
  };
}

export interface Provider {
  id: string;
  services: string[];
  service_kinds: Record<string, string[]>;
  auth: string;
  callback_uri: string | null;
  tenant_default: string | null;
  client_secret_ends?: boolean;
  can_revoke: boolean;
  pasted_token?: boolean;
  opt_in_services?: string[];
}

/** Microsoft as the server lists it: two services into sources of different kinds, a tenant, no upstream revoke. */
export const MICROSOFT: Provider = {
  id: "microsoft", services: ["outlook_mail", "outlook_calendar", "teams_chat", "teams_transcripts"],
  service_kinds: { outlook_mail: ["mailbox"], outlook_calendar: ["calendar"], teams_chat: ["chat"], teams_transcripts: ["meeting"] }, private_services: ["teams_chat"], auth: "oauth",
  callback_uri: "https://brain.example.test/admin/connectors/callback/microsoft", tenant_default: "common", client_secret_ends: true, can_revoke: false,
};

export interface Calendar { id: string; summary: string; primary: boolean; access_role: string; selected: boolean }

/** Slack as the server lists it: public channels, private ones on request, and a pasted bot token beside OAuth. */
export const SLACK: Provider = {
  id: "slack", services: ["slack", "slack_private"], service_kinds: { slack: ["chat"], slack_private: ["chat"] }, auth: "oauth",
  callback_uri: "https://brain.example.test/admin/connectors/callback/slack", tenant_default: null, can_revoke: true,
  pasted_token: true, opt_in_services: ["slack_private"],
};

export interface Channel { id: string; name: string; is_private: boolean; is_member: boolean; selected: boolean }

/** GitHub as the server lists it: a pasted fine-grained token into a github source, nothing to revoke upstream. */
export const GITHUB: Provider = {
  id: "github", services: ["github"], service_kinds: { github: ["github"] }, auth: "api_key", callback_uri: null, tenant_default: null, can_revoke: false,
};

export interface Repo { full_name: string; private: boolean; archived: boolean; selected: boolean }

export interface Site { id: string; name: string; web_url: string | null; selected: boolean; listed?: boolean }
export interface SharedDrive { id: string; name: string; selected: boolean; listed?: boolean }

export interface MailFolder { id: string; name: string; children: number; kind: string | null; parent: string | null }
export interface TeamsChat { id: string; name: string | null; type: "oneOnOne" | "group" | "meeting" | null; last_at: string | null; listed: boolean; excluded: boolean }
/** A folder of Google Drive (parent "root") or of a Microsoft drive (parent its key). */
export interface DriveFolder { key: string; name: string; parent: string }
/** What an account reads and what is stored of it, for the pickers with more than one answer to a save. */
export interface PickerState {
  /** The pages stored per calendar, chat, site and so on; one that is not here has none. */
  stored: Record<string, number>;
  /** Pages the next save finds more than the preview did. */
  grow: number;
  /** Pages of something that is read but that the provider's list lacks today; a save drops it with the rest. */
  hidden: number;
  /** The most pages one save removes; the next sync takes the rest. */
  atOnce: number;
  /** Which stored pages come from a site is not known before a sync. */
  notReady: boolean;
  /** The next read or save is refused with this. */
  refuse: { status: number; body: Record<string, unknown> } | null;
  mail: { folders: MailFolder[]; selected: Array<{ id: string; name: string | null; deleted: boolean; stored: number; only: number }>; unplaced: number; max: number };
  chats: { chats: TeamsChat[]; complete: boolean };
  drives: Array<{ key: string; name: string; service: string; site?: string }>;
  folders: DriveFolder[];
  scope: { revision: number; excluded: string[]; ready: boolean; held: number; digest: string | null };
}
const pickerState = (): PickerState => ({
  stored: {}, grow: 0, hidden: 0, atOnce: 500, notReady: false, refuse: null,
  mail: {
    folders: [
      { id: "inbox", name: "Inbox", children: 0, kind: "inbox", parent: null }, { id: "sent", name: "Sent Items", children: 0, kind: "sentitems", parent: null },
      { id: "archive", name: "Archive", children: 0, kind: "archive", parent: null }, { id: "projects", name: "Projects", children: 2, kind: null, parent: null },
      { id: "atlas", name: "Atlas", children: 0, kind: null, parent: "projects" }, { id: "borealis", name: "Borealis", children: 0, kind: null, parent: "projects" },
    ],
    selected: [
      { id: "inbox", name: "Inbox", deleted: false, stored: 340, only: 312 }, { id: "sent", name: "Sent Items", deleted: false, stored: 0, only: 0 },
      { id: "atlas", name: "Atlas", deleted: false, stored: 12, only: 12 }, { id: "gone", name: "Old customers", deleted: true, stored: 7, only: 7 },
    ],
    unplaced: 0, max: 30,
  },
  chats: {
    chats: [
      { id: "19:launch", name: "Launch crew", type: "group", last_at: "2026-11-09T10:00:00Z", listed: true, excluded: false },
      { id: "19:ben", name: "Ben Okafor", type: "oneOnOne", last_at: "2026-11-08T10:00:00Z", listed: true, excluded: false },
      { id: "19:standup", name: null, type: "meeting", last_at: null, listed: true, excluded: false },
      { id: "19:old", name: "Old project", type: "group", last_at: null, listed: false, excluded: true },
    ],
    complete: false,
  },
  drives: [{ key: "od", name: "Documents", service: "onedrive" }, { key: "sp", name: "Documents", service: "sharepoint", site: "Team site" }],
  folders: [
    { key: "g1", name: "Contracts", parent: "root" }, { key: "g2", name: "Photos", parent: "root" }, { key: "g3", name: "Signed", parent: "g1" },
    { key: "od/1", name: "Payroll", parent: "od" }, { key: "od/2", name: "Travel", parent: "od" }, { key: "od/3", name: "2026", parent: "od/2" }, { key: "sp/1", name: "Drafts", parent: "sp" },
  ],
  scope: { revision: 1, excluded: [], ready: true, held: 0, digest: null },
});

export interface AutomationState {
  pickers: PickerState;
  connectors: {
    enabled: boolean;
    reason: string | null;
    kek_id: string | null;
    providers: Provider[];
    sources: Array<{ id: string; kind: string; collection_id?: string | null }>;
    accounts: Account[];
    attention_total?: number;
    clients: Array<{ provider: string; client_id: string; tenant: string | null; secret_ends_on?: string | null; updated_at: string }>;
    /** Collections mode: the connect form asks where a source in no collection goes. */
    access_model?: "collections";
    collections?: Array<{ id: string; display_name: string; visibility: string }>;
  };
  /** The cards of inbound links, and what was asked of them. */
  webhooks: WebhookStatusView[];
  webhookPosts: string[];
  failConnectors: number;
  /** Holds the next account list back until the check calls `release`. */
  holdConnectors?: Promise<void>;
  /** The sources no chat reads (GET /admin/api/sources/unread); empty unless a check sets it. */
  unread?: Record<string, unknown>;
  /** Who a placement preview says gains the source. */
  placementGain?: Array<{ kind: string; id: string; member: string | null; sources: string[] }>;
  calendars: { calendars: Calendar[] };
  channels: { channels: Channel[]; private_channels: boolean };
  /** A person's own Slack (slack_user): every conversation she is in, and which are skipped. */
  conversations: { conversations: Array<{ id: string; name: string; kind: "channel" | "im" | "mpim"; private: boolean; excluded: boolean }>; complete: boolean };
  /** The SharePoint site list, or a refusal the server answers with instead. */
  sites: { sites: Site[]; complete?: boolean } | { status: number; body: Record<string, unknown> };
  /** The Google shared drive list: `all` while no list is saved. */
  sharedDrives: { all: boolean; drives: SharedDrive[]; complete?: boolean };
  /** The repositories a GitHub account's token reads, for the owner's and a member's picker alike. */
  repos: { repos: Repo[]; complete: boolean; max: number };
  memberConnect: { enabled: boolean; default_spend_usd: number; default_items: number };
  /** The member's own /app/api/connectors, or the refusal code it answers with while member connect is off. */
  member: { off: string | null; connectors: { member_connect: boolean; providers: unknown[]; default_caps: unknown; accounts: MemberAccount[] } };
  daemons: unknown;
  pausedSpend: unknown[];
  holds: Array<Record<string, unknown>>;
  rowHolds: Array<Record<string, unknown>>;
  proposals: Array<Record<string, unknown>>;
  /** The two review lists that show only when their feature is on; absent means off. */
  people?: { enabled: boolean; blocked: "no_source" | "daily_limit" | null; /** Which count of the mail the list comes from. */ count?: number; people: Array<{ slug: string; name: string; mentions: number }> };
  links?: { enabled: boolean; links: Array<Record<string, unknown>> };
}

export const OWNER = "owner@example.test";

export function account(over: Partial<Account> = {}): Account {
  return {
    id: "6f1c1f4e-3a2b-4c5d-8e9f-0a1b2c3d4e5f", source_id: "cal", provider: "google", services: ["calendar"],
    account_label: OWNER, member_id: null, owner_name: null, status: "active", status_reason: null, enabled: true, spend_cap_usd_daily: 1, item_cap_daily: 5000,
    last_success_at: "2026-11-09T11:00:00Z", held_items: 0, held_deletes: 0, notices: [],
    credential: { scopes: ["https://www.googleapis.com/auth/calendar.readonly"], expires_at: null, granted_at: "2026-11-08T12:00:00.000Z" },
    last_run: { status: "success", stop_reason: null, at: "2026-11-09T11:00:00Z", http_status: null, error: null, items: 49, pages_written: 49, items_failed: 0 },
    needs_reconnect: false, grant_expiry: null, ...over,
  };
}

export function scenario(over: Partial<AutomationState["connectors"]> = {}): AutomationState {
  return {
    connectors: {
      enabled: true, reason: null, kek_id: "k1",
      providers: [{
        id: "google", services: ["calendar"], service_kinds: { calendar: ["calendar"] }, auth: "oauth",
        callback_uri: "https://brain.example.test/admin/connectors/callback/google", tenant_default: null, can_revoke: true,
      }],
      sources: [{ id: "default", kind: "other" }, { id: "cal", kind: "calendar" }],
      accounts: [account()],
      clients: [],
      ...over,
    },
    pickers: pickerState(),
    webhooks: [],
    webhookPosts: [],
    failConnectors: 0,
    calendars: {
      calendars: [
        { id: "primary-id@example.test", summary: OWNER, primary: true, access_role: "owner", selected: true },
        { id: "team@group.calendar.example.test", summary: "Team", primary: false, access_role: "reader", selected: false },
        { id: "holidays@group.calendar.example.test", summary: "Holidays", primary: false, access_role: "reader", selected: true },
      ],
    },
    channels: {
      channels: [
        { id: "C0GENERAL1", name: "general", is_private: false, is_member: true, selected: false },
        { id: "C0RANDOM01", name: "random", is_private: false, is_member: false, selected: false },
      ],
      private_channels: false,
    },
    conversations: {
      conversations: [
        { id: "C0GENERAL1", name: "general", kind: "channel", private: false, excluded: false },
        { id: "D0OWNERBEN", name: "Ben Okafor", kind: "im", private: true, excluded: false },
        { id: "G0SECRET01", name: "secret", kind: "channel", private: true, excluded: true },
      ],
      complete: true,
    },
    sites: {
      sites: [
        { id: "contoso.sharepoint.com,11111111-1111-4111-8111-aaaaaaaaaaa1,22222222-2222-4222-8222-bbbbbbbbbbb2", name: "Team", web_url: "https://contoso.sharepoint.com/sites/Team", selected: true },
        { id: "contoso.sharepoint.com,33333333-3333-4333-8333-ccccccccccc3,44444444-4444-4444-8444-ddddddddddd4", name: "Sales", web_url: "https://contoso.sharepoint.com/sites/Sales", selected: false },
      ],
    },
    sharedDrives: {
      all: true,
      drives: [
        { id: "0AEngineeringDrive1", name: "Engineering", selected: true },
        { id: "0ASalesDrive2", name: "Sales", selected: true },
      ],
    },
    memberConnect: { enabled: false, default_spend_usd: 0.3, default_items: 5000 },
    member: {
      off: null,
      connectors: {
        member_connect: true,
        providers: [
          { id: "google", services: ["gmail", "calendar", "drive"], service_kinds: { gmail: "mailbox", calendar: "calendar", drive: "drive" } },
          { id: "microsoft", services: ["outlook_mail", "outlook_calendar", "onedrive"], service_kinds: { outlook_mail: "mailbox", outlook_calendar: "calendar", onedrive: "drive" } },
        ],
        default_caps: { spend_cap_usd_daily: 0.3, item_cap_daily: 5000 },
        accounts: [memberAccount()],
      },
    },
    daemons: {
      scheduler: { enabled_here: true, leader: { holder: "brain-1:42", tick_age_s: 12, live: true } },
      paused_all: null,
      daemons: [
        { name: "briefing", kind: "brain", schedule: "0 7 * * * @ Europe/Berlin", lane: "slow", paid: false, enabled: true, env_disabled: false, paused: null,
          next_window: "2026-11-10", last_window: "2026-11-09", last_run_at: "2026-11-09T07:00:05Z", last_outcome: "succeeded", consecutive_failures: 0, sources: [] },
        { name: "connector_sync", kind: "brain", schedule: "*/15 * * * * @ UTC", lane: "fast", paid: false, enabled: true, env_disabled: false,
          paused: { by: "operator", reason: "noisy", at: "2026-11-09T10:00:00Z" },
          next_window: null, last_window: null, last_run_at: null, last_outcome: null, consecutive_failures: 0, sources: [] },
      ],
      digest: { on: true, blocker: null, to: ["telegram"], last_sent_at: "2026-11-09T06:00:12Z", next_at: "2026-11-10T06:00:00Z" },
    },
    pausedSpend: [],
    holds: [],
    rowHolds: [],
    proposals: [],
    repos: {
      repos: [
        { full_name: "acme/widgets", private: false, archived: false, selected: false },
        { full_name: "acme/secret-plans", private: true, archived: false, selected: false },
      ],
      complete: true,
      max: 50,
    },
  };
}

export const automation = {
  state: scenario(),
  posts: [] as Array<{ path: string; body: Record<string, unknown> }>,
  /** What containers/preview was asked, apart from the saves. */
  previews: [] as Array<Record<string, unknown>>,
  /** The query strings the people list was asked with, in order. */
  peopleAsks: [] as string[],
  /** How many times the member's connector list was asked for since the last reset. */
  memberLoads: 0,
  /** The query strings the spend routes were asked with, in order. */
  spendAsks: [] as string[],
  /** People in the contacts account's address book. */
  contacts: 42,
  /** How many times a count of older mail was asked for since the last reset. */
  mailCounts: 0,
  reset(next: AutomationState) {
    this.state = next;
    this.posts = [];
    this.previews = [];
    this.memberLoads = 0;
    this.peopleAsks = [];
    this.spendAsks = [];
    this.contacts = 42;
    this.mailCounts = 0;
  },
};

const OWNED = ["/admin/api/sources/", "/app/api/connectors", "/app/api/telegram", "/app/api/spend", "/admin/api/connectors", "/admin/api/daemons", "/admin/api/spend/", "/admin/api/write-gate/", "/admin/api/trust/", "/admin/api/review/", "/admin/api/webhooks", "/admin/api/telegram", "/admin/api/email"];
const TELEGRAM_OFF = {
  bot: { configured: false, bot_username: null, enabled: false, notify: false, connected: false, connected_at: null, last_update_at: null, last_error: null },
  webhook: null, chats: [], vault: { ready: true, reason: null }, public_url: true, member_link: true,
};
/** The Email card with nothing set up. */
const EMAIL_OFF = {
  ready: false, problems: ["no SMTP server is set", "no From address is set"], vault: { ready: true }, password: { set: false, stale: false, updated_at: null },
  needs_password: false, owner_email: null, unsubscribe_links: true,
};
/** The member's Telegram card with the bot not set up: it says so and offers no link. */
const MEMBER_TELEGRAM_OFF = { available: false, reason: "bot_not_connected", bot_username: null, chats: [] };
/** 60 people, costliest first: the owner, 58 members and the brain. */
const SPEND_PEOPLE = [
  { person: "owner", display_name: "Owner", usd: 9, calls: 90, by_feature: [{ feature: "chat", usd: 6, calls: 60 }, { feature: "embedding", usd: 3, calls: 30 }] },
  ...Array.from({ length: 58 }, (_, i) => ({ person: `member:p${i + 1}`, display_name: `Person ${i + 1}`, usd: 5 - i * 0.05, calls: 10, by_feature: [{ feature: "chat", usd: 5 - i * 0.05, calls: 10 }] })),
  { person: "brain", display_name: "Brain (background work)", usd: 0.01, calls: 1, by_feature: [{ feature: "embedding", usd: 0.01, calls: 1 }] },
];
const contactsLook = (n: number) => ({
  confirmed: false, contacts: n, would_create: n, would_update: 0, would_link: 5, ambiguous: 2, failed: 0, incomplete: false, truncated: false, plan_hash: `plan-${n}`,
});
const PREVIEW = { pages: 3, chunks: 9, facts: 2, timeline_events: 1, plan_hash: "0123456789abcdef" };

/** The lists of what an account reads that have a server of their own here; null for another path. */
function pickerRead(path: string, search: URLSearchParams, st: PickerState): Response | null {
  const { mail, chats, scope } = st;
  const parent = search.get("parent");
  switch (path) {
    case "mail-folders": {
      const folders = mail.folders.filter((f) => f.parent === parent).map((f) => ({ ...f, selected: mail.selected.some((x) => x.id === f.id) }));
      return Response.json(parent !== null ? { parent, complete: true, folders, selected: mail.selected.map(({ id }) => ({ id })) }
        : { parent, complete: true, folders, saved: true, left_out: [], max: mail.max, selected: mail.selected, unplaced: mail.unplaced });
    }
    case "teams-chats": return Response.json({ ...chats, max: 2000 });
    case "ms-folders": case "drive-folders": {
      const rest = { excluded: scope.excluded, revision: scope.revision, max: 200 };
      if (path === "ms-folders" && parent === null) return Response.json({ drives: st.drives, ...rest });
      const id = path === "ms-folders" ? "key" : "id";
      return Response.json({ parent, complete: true, folders: st.folders.filter((f) => f.parent === parent).map((f) => ({ [id]: f.key, name: f.name, excluded: scope.excluded.includes(f.key) })), ...rest });
    }
    case "ms-scope": case "drive-scope": return Response.json(scope);
    default: return null;
  }
}

function refusal(st: PickerState): Response | null {
  const no = st.refuse;
  st.refuse = null;
  return no && Response.json(no.body, { status: no.status });
}

/** What is ticked after a save: a selected one the list did not show stays unless it is unticked by name. */
const withUnlisted = (ticked: unknown, untick: unknown, had: Array<{ id: string; selected: boolean; listed?: boolean }>): Set<string> =>
  new Set([...(ticked as string[] | null ?? []), ...had.filter((x) => x.listed === false && x.selected && !(untick as string[] | undefined ?? []).includes(x.id)).map((x) => x.id)]);

/** What a save does with the pages of what it stops reading: the refusal, or what to add to its answer. */
function leave(ids: string[], body: Record<string, unknown>, st: PickerState): Response | { removed?: number; remaining?: number } {
  if (body.pages !== "remove") return {};
  const first = ids[0];
  if (st.grow > 0 && first !== undefined) {
    st.stored[first] = (st.stored[first] ?? 0) + st.grow;
    st.grow = 0;
  }
  const pages = ids.reduce((n, x) => n + (st.stored[x] ?? 0), st.hidden);
  if (body.count !== pages) return Response.json({ error: "stale_preview", pages, removing: 0 }, { status: 409 });
  for (const x of ids) delete st.stored[x];
  const removed = Math.min(pages, st.atOnce);
  return { removed, remaining: pages - removed };
}

/** The saves behind `pickerRead`; null for another path. */
function pickerSave(path: string, body: Record<string, unknown>, st: PickerState): Response | null {
  const { mail, chats, scope } = st;
  switch (path) {
    case "mail-folders": {
      const next = body.folders as string[];
      const dropped = mail.selected.filter((x) => !next.includes(x.id));
      if (dropped.length > 0 && body.left_out === undefined) return Response.json({ error: "left_out_required", dropped: dropped.length }, { status: 400 });
      mail.selected = next.map((id) => mail.selected.find((x) => x.id === id) ?? { id, name: mail.folders.find((f) => f.id === id)?.name ?? null, deleted: false, stored: 0, only: 0 });
      return Response.json({ ok: true, folders: next, changed: true });
    }
    case "teams-chats": {
      const out = [...body.exclude as string[], ...chats.chats.filter((c) => !c.listed && c.excluded && !(body.untick as string[] | undefined ?? []).includes(c.id)).map((c) => c.id)];
      const did = leave(chats.chats.filter((c) => !c.excluded && out.includes(c.id)).map((c) => c.id), body, st);
      if (did instanceof Response) return did;
      chats.chats = chats.chats.map((c) => ({ ...c, excluded: out.includes(c.id) }));
      return Response.json({ ok: true, exclude: out, ...did });
    }
    case "ms-folders": case "drive-folders": {
      const folders = body.folders as string[];
      const changed = [...folders].sort().join() !== [...scope.excluded].sort().join();
      if (changed) st.scope = { revision: scope.revision + 1, excluded: folders, ready: false, held: 0, digest: null };
      return Response.json({ ok: true, folders, revision: st.scope.revision, changed });
    }
    case "ms-scope/confirm": case "drive-scope/confirm":
      if (st.grow > 0) st.scope = { ...scope, held: scope.held + st.grow, digest: `d${scope.held + st.grow}` };
      st.grow = 0;
      if (body.revision !== st.scope.revision || body.count !== st.scope.held || body.digest !== st.scope.digest) return Response.json({ error: "stale_preview" }, { status: 409 });
      st.scope = { ...st.scope, held: 0, digest: null };
      return Response.json({ ok: true, confirmed: body.count });
    default: return null;
  }
}

/** Answers an automation route, or null for a path it does not own. */
export async function automationRoute(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  const st = automation.state;
  if (!OWNED.some((prefix) => path.startsWith(prefix))) return null;
  if (path.startsWith("/app/api/connectors")) return memberRoute(request, path, st);
  if (path === "/app/api/telegram" && request.method === "GET") return Response.json(MEMBER_TELEGRAM_OFF);
  if (path === "/app/api/spend" && request.method === "GET") {
    automation.spendAsks.push(url.search);
    const days = Number(url.searchParams.get("days"));
    return Response.json({ person: "member:erin", display_name: "Erin Example", days, usd: days === 7 ? 0.25 : 1.5, calls: days === 7 ? 3 : 12,
      by_feature: [{ feature: "chat", usd: days === 7 ? 0.25 : 1.2, calls: days === 7 ? 3 : 10 }, ...(days === 7 ? [] : [{ feature: "page_put", usd: 0.3, calls: 2 }])] });
  }
  if (path === "/admin/api/spend/people" && request.method === "GET") {
    automation.spendAsks.push(url.search);
    const q = (url.searchParams.get("q") ?? "").toLowerCase();
    const limit = Number(url.searchParams.get("limit") ?? 50);
    const all = SPEND_PEOPLE.filter((p) => q === "" || p.display_name.toLowerCase().includes(q));
    const start = url.searchParams.get("cursor") === null ? 0 : Number(url.searchParams.get("cursor"));
    const page = all.slice(start, start + limit);
    return Response.json({ days: 30, people: page, next_cursor: start + limit < all.length ? String(start + limit) : null });
  }
  const hookLink = /^\/admin\/api\/webhooks\/voicenotes\/(link|rotate)$/.exec(path);
  if (hookLink) {
    st.webhookPosts.push(hookLink[1]!);
    const token = `mwh_${(hookLink[1] === "link" ? "x" : "y").repeat(43)}`;
    return Response.json({ ok: true, url: `https://brain.example.test/hooks/voicenotes/${token}`, path: `/hooks/voicenotes/${token}`, status: st.webhooks[0] });
  }
  if (request.method === "GET") {
    if (path === "/admin/api/sources/unread") return Response.json(st.unread ?? { sources: [], private: [] });
    if (path === "/admin/api/connectors") {
      await st.holdConnectors;
      if (st.failConnectors > 0) {
        st.failConnectors -= 1;
        return Response.json({ error: "temporarily unavailable" }, { status: 503 });
      }
      return Response.json({ ...st.connectors, accounts: st.connectors.accounts.map(heldListed) });
    }
    if (path === "/admin/api/connectors/member-connect") return Response.json(st.memberConnect);
    if (/\/accounts\/[^/]+\/deletions$/.test(path)) return Response.json(heldAnswer(st.connectors.accounts.find((x) => x.id === path.split("/").at(-2))?.held));
    const list = /\/accounts\/[^/]+\/([a-z-]+)$/.exec(path);
    if (list) {
      const refused = refusal(st.pickers);
      if (refused) return refused;
      const answer = pickerRead(list[1]!, url.searchParams, st.pickers);
      if (answer) return answer;
    }
    if (/\/accounts\/[^/]+\/preview$/.test(path)) return Response.json(PREVIEW);
    if (/\/accounts\/[^/]+\/history$/.test(path)) return Response.json(historyOf(st.connectors.accounts.find((x) => x.id === path.split("/").at(-2))!));
    if (/\/accounts\/[^/]+\/calendars$/.test(path)) return Response.json(st.calendars);
    const channelsOf = /\/accounts\/([^/]+)\/channels$/.exec(path);
    if (channelsOf) {
      const own = st.connectors.accounts.find((x) => x.id === channelsOf[1])?.services.includes("slack_user") === true;
      return Response.json(own ? st.conversations : st.channels);
    }
    if (/\/accounts\/[^/]+\/sharepoint-sites$/.test(path)) return "status" in st.sites ? Response.json(st.sites.body, { status: st.sites.status }) : Response.json(st.sites);
    if (/\/accounts\/[^/]+\/shared-drives$/.test(path)) return Response.json(st.sharedDrives);
    if (/\/accounts\/[^/]+\/facts$/.test(path)) return Response.json({
      account_id: path.split("/").at(-2), documents: true, member_owned: false, facts_extraction: false, facts_cap_usd_daily: 0, spend_cap_usd_daily: 1,
      item_cap_daily: 500, max_cap_usd: 20, extraction_on: true, brain_daily_budget_usd: 5, refusal: null,
      estimate: { eligible_pages: 601, est_usd_typical: 2.4, est_usd_worst: 18.2, model: "claude-haiku", pages_per_day_last7: 1.5 },
    });
    if (/\/accounts\/[^/]+\/repos$/.test(path)) return Response.json(st.repos);
    // The Connections page also renders the webhook, Telegram and Email cards; none is set up here.
    if (path === "/admin/api/webhooks") return Response.json({ webhooks: st.webhooks, sources: [], preferred_source_id: null, rotate_overlap_seconds: 3600 });
    if (path === "/admin/api/webhooks/voicenotes/events") return Response.json({ events: [] });
    if (path === "/admin/api/telegram") return Response.json(TELEGRAM_OFF);
    if (path === "/admin/api/email") return Response.json(EMAIL_OFF);
    if (path === "/admin/api/daemons") return Response.json(st.daemons);
    if (path === "/admin/api/spend/paused") return Response.json({ paths: st.pausedSpend });
    if (path === "/admin/api/write-gate/holds") return Response.json({ holds: st.holds });
    if (path === "/admin/api/write-gate/rows") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const found = st.rowHolds.filter((h) => JSON.stringify(h).toLowerCase().includes(q));
      const start = Number(url.searchParams.get("cursor") ?? 0);
      const end = start + Number(url.searchParams.get("limit") ?? 200);
      return Response.json({ holds: found.slice(start, end), total: found.length, next_cursor: end < found.length ? String(end) : null });
    }
    if (path === "/admin/api/review/people") {
      automation.peopleAsks.push(url.search);
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const found = (st.people?.people ?? []).filter((c) => c.name.toLowerCase().includes(q));
      // A cursor belongs to one count of the mail, like the server's.
      const [count, from] = (url.searchParams.get("cursor") ?? `${st.people?.count ?? 1}.0`).split(".").map(Number) as [number, number];
      if (count !== (st.people?.count ?? 1)) return Response.json({ enabled: true, blocked: null, people: [], next_cursor: null, expired: true });
      const start = from;
      const end = start + Number(url.searchParams.get("limit") ?? 50);
      return Response.json({ enabled: st.people?.enabled ?? false, blocked: st.people?.blocked ?? null, people: found.slice(start, end), next_cursor: end < found.length ? `${count}.${end}` : null });
    }
    if (path === "/admin/api/review/links") return Response.json(st.links ?? { enabled: false, links: [] });
    if (path === "/admin/api/trust/proposals") return Response.json({ proposals: st.proposals });
    return null;
  }
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  if (path.endsWith("/containers/preview")) {
    automation.previews.push(body);
    if (st.pickers.notReady) return Response.json({ error: "not_ready" }, { status: 409 });
    return Response.json({ pages: (body.ids as string[]).reduce((n, x) => n + (st.pickers.stored[x] ?? 0), 0), removing: 0 });
  }
  automation.posts.push({ path, body });
  if (path === "/admin/api/review/people/decide") {
    const waits = st.people?.people.some((c) => c.slug === body.slug) === true;
    if (st.people) st.people.people = st.people.people.filter((c) => c.slug !== body.slug);
    if (!waits) return Response.json({ status: "already_decided" }, { status: 409 });
    return Response.json(body.decision === "approve" ? { status: "approved", blocked: st.people?.blocked ?? null } : { status: "rejected" });
  }
  if (path.startsWith("/admin/api/review/links/")) {
    if (!st.links?.links.length) return Response.json({ status: "not_found" }, { status: 404 });
    st.links.links = [];
    return Response.json({ status: "dismissed" });
  }
  if (/^\/admin\/api\/sources\/[^/]+\/place$/.test(path)) {
    return Response.json({ ok: true, dry_run: body.dry_run === true, diff: { revision: 7, known: true, gain: st.placementGain ?? [], lose: [] } });
  }
  if (/^\/admin\/api\/sources\/[^/]+\/private-ok$/.test(path)) return Response.json({ ok: true, private_ok: true });
  if (path === "/admin/api/connectors/sources") {
    if (st.connectors.sources.some((s) => s.id === body.id)) return Response.json({ error: "source_exists" }, { status: 409 });
    st.connectors.sources.push({ id: String(body.id), kind: String(body.kind) });
    return Response.json({ ok: true, id: body.id, kind: body.kind });
  }
  if (path === "/admin/api/connectors/member-connect" && request.method === "PUT") {
    st.memberConnect = { ...st.memberConnect, ...body };
    return Response.json(st.memberConnect);
  }
  const caps = /^\/admin\/api\/connectors\/([^/]+)\/caps$/.exec(path);
  if (caps && request.method === "PATCH") {
    const a = st.connectors.accounts.find((x) => x.id === caps[1]);
    if (!a) return Response.json({ error: "account_not_found" }, { status: 404 });
    if (typeof body.spend_cap_usd_daily === "number") a.spend_cap_usd_daily = body.spend_cap_usd_daily;
    if (typeof body.item_cap_daily === "number") a.item_cap_daily = body.item_cap_daily;
    return Response.json({ ok: true, spend_cap_usd_daily: a.spend_cap_usd_daily, item_cap_daily: a.item_cap_daily });
  }
  const acct = /^\/admin\/api\/connectors\/accounts\/([^/]+)\/(.+)$/.exec(path);
  if (acct) {
    const a = st.connectors.accounts.find((x) => x.id === acct[1]);
    if (!a) return Response.json({ error: "account_not_found" }, { status: 404 });
    const refused = refusal(st.pickers);
    if (refused) return refused;
    const saved = pickerSave(acct[2]!, body, st.pickers);
    if (saved) return saved;
    switch (acct[2]) {
      case "facts":
        return Response.json({ ok: true, facts_extraction: body.enable, facts_cap_usd_daily: body.cap_usd ?? 0 });
      case "mail-tiers":
        if (body.mail_tiers !== "record" && body.mail_tiers !== "none") return Response.json({ error: "invalid_mail_tiers" }, { status: 400 });
        a.mail_tiers = body.mail_tiers;
        return Response.json({ ok: true, account_id: a.id, mail_tiers: a.mail_tiers });
      case "history/preview":
        // The first answer to a long count says how far it got.
        automation.mailCounts += 1;
        return automation.mailCounts === 1
          ? Response.json({ ok: true, done: false, threads: 1240 })
          : Response.json({ ok: true, done: true, threads: 2727, new_threads: 2700, est_embed_usd: 0.1636, truncated: false, days_at_limits: 1, revision: "rev-mail" });
      case "history":
        setHistory(a, body.days as number);
        return Response.json({ ok: true, days: body.days, keep_days: body.keep_days ?? 180 });
      case "contacts/preview":
        return Response.json({ ok: true, preview: contactsLook(automation.contacts), revision: "rev-1" });
      case "contacts":
        // The address book grows by one before the first confirmation arrives.
        if (automation.contacts === 42) automation.contacts = 43;
        if (body.plan_hash !== contactsLook(automation.contacts).plan_hash) return Response.json({ error: "stale_plan", preview: contactsLook(automation.contacts) }, { status: 409 });
        a.contacts_confirmed = true;
        a.enabled = true;
        return Response.json({ ok: true, enabled: true });
      case "enable": case "disable":
        a.enabled = acct[2] === "enable";
        return Response.json({ ok: true, enabled: a.enabled });
      case "disconnect":
        if (body.confirm_label !== a.account_label) return Response.json({ error: "confirm_mismatch" }, { status: 400 });
        a.status = "revoked";
        a.enabled = false;
        return Response.json({ ok: true, revoked: st.connectors.providers.find((p) => p.id === a.provider)?.can_revoke ?? false, credential_kept: false });
      case "delete-data":
        return Response.json({ ok: true, deleted: PREVIEW.pages, changed: 0 });
      case "deletions/confirm": return settleHeld(a, body, "confirmed");
      case "deletions/reject": return settleHeld(a, body, "kept");
      case "deletions/restore": return bringBackHeld(a, body);
      case "calendars": {
        const chosen = new Set(Array.isArray(body.calendars) ? body.calendars as string[] : []);
        const did = leave(st.calendars.calendars.filter((c) => c.selected && !c.primary && !chosen.has(c.id)).map((c) => c.id), body, st.pickers);
        if (did instanceof Response) return did;
        st.calendars.calendars = st.calendars.calendars.map((c) => ({ ...c, selected: c.primary || chosen.has(c.id) }));
        return Response.json({ ok: true, calendars: [...chosen], ...did });
      }
      case "channels": {
        if (Array.isArray(body.exclude)) {
          const skip = new Set(body.exclude as string[]);
          const did = leave(st.conversations.conversations.filter((c) => !c.excluded && skip.has(c.id)).map((c) => c.id), body, st.pickers);
          if (did instanceof Response) return did;
          st.conversations.conversations = st.conversations.conversations.map((c) => ({ ...c, excluded: skip.has(c.id) }));
          return Response.json({ ok: true, exclude: [...skip], ...did });
        }
        const chosen = new Set(Array.isArray(body.channels) ? body.channels as string[] : []);
        const did = leave(st.channels.channels.filter((c) => c.selected && !chosen.has(c.id)).map((c) => c.id), body, st.pickers);
        if (did instanceof Response) return did;
        st.channels.channels = st.channels.channels.map((c) => ({ ...c, selected: chosen.has(c.id) }));
        return Response.json({ ok: true, channels: [...chosen], ...did });
      }
      case "sharepoint-sites": {
        if ("status" in st.sites) return Response.json(st.sites.body, { status: st.sites.status });
        const chosen = withUnlisted(body.sites, body.untick, st.sites.sites);
        const did = leave(st.sites.sites.filter((x) => x.selected && !chosen.has(x.id)).map((x) => x.id), body, st.pickers);
        if (did instanceof Response) return did;
        st.sites.sites = st.sites.sites.map((x) => ({ ...x, selected: chosen.has(x.id) }));
        return Response.json({ ok: true, sites: [...chosen], ...did });
      }
      case "shared-drives": {
        const all = body.drives === null;
        const chosen = withUnlisted(body.drives, body.untick, st.sharedDrives.drives);
        const did = leave(all ? [] : st.sharedDrives.drives.filter((d) => d.selected && !chosen.has(d.id)).map((d) => d.id), body, st.pickers);
        if (did instanceof Response) return did;
        st.sharedDrives = { all, drives: st.sharedDrives.drives.map((d) => ({ ...d, selected: all || chosen.has(d.id) })) };
        return Response.json({ ok: true, all, drives: [...chosen], ...did });
      }
      case "repos": {
        const chosen = new Set(Array.isArray(body.repos) ? body.repos as string[] : []);
        const did = leave(st.repos.repos.filter((r) => r.selected && !chosen.has(r.full_name)).map((r) => r.full_name), body, st.pickers);
        if (did instanceof Response) return did;
        st.repos.repos = st.repos.repos.map((r) => ({ ...r, selected: chosen.has(r.full_name) }));
        return Response.json({ ok: true, repos: [...chosen], ...did });
      }
      case "retry-held": {
        const retried = a.held_items;
        a.held_items = 0;
        return Response.json({ ok: true, retried });
      }
    }
  }
  if (/^\/admin\/api\/connectors\/[^/]+\/start$/.test(path)) {
    if (!st.connectors.enabled) return Response.json({ error: "connectors_disabled" }, { status: 403 });
    return Response.json({ authorize_url: "https://accounts.example.test/o/oauth2/auth?state=fixture", expires_at: "2026-11-09T12:10:00Z" });
  }
  if (/^\/admin\/api\/connectors\/[^/]+\/client$/.test(path)) return Response.json({ ok: true, client_id: body.client_id });
  const ends = /^\/admin\/api\/connectors\/([^/]+)\/client\/secret-ends$/.exec(path);
  if (ends) {
    for (const c of st.connectors.clients) if (c.provider === ends[1]) c.secret_ends_on = body.secret_ends_on as string | null;
    return Response.json({ ok: true, secret_ends_on: body.secret_ends_on });
  }
  const key = /^\/admin\/api\/connectors\/([^/]+)\/key$/.exec(path);
  if (key) {
    // A GitHub token names its login: the new account shows on the next list.
    if (key[1] === "github") {
      st.connectors.accounts.push(account({
        id: "3b9e6c1a-2d4f-4a8b-9c0d-1e2f3a4b5c6d", provider: "github", services: ["github"], source_id: String(body.source_id), account_label: "owner-gh",
        enabled: false, credential: { scopes: [], expires_at: null, granted_at: "2026-11-09T12:00:00.000Z" }, last_run: null, last_success_at: null,
      }));
    }
    return Response.json({ ok: true, reconnected: false, account: {} });
  }
  if (/^\/admin\/api\/connectors\/[^/]+\/client\/delete$/.test(path)) return Response.json({ ok: true, deleted: true });
  if (path === "/admin/api/daemons/control" && body.daemon === "digest" && body.action === "enable") {
    const report = st.daemons as { digest: object };
    report.digest = { ...report.digest, on: true, blocker: null, next_at: "2026-11-10T06:00:00Z" };
  }
  if (path === "/admin/api/daemons/control") return Response.json({ ok: true, action: body.action, daemon: body.daemon, source_id: "*" });
  if (path === "/admin/api/spend/resume") {
    st.pausedSpend = [];
    return Response.json({ ok: true, resumed: true });
  }
  const decide = /^\/admin\/api\/write-gate\/holds\/(\d+)\/decide$/.exec(path);
  if (decide) {
    const hold = st.holds.find((h) => String(h.id) === decide[1]);
    if (!hold) return Response.json({ status: "not_found" }, { status: 404 });
    hold.decision = body.decision === "approve" ? "approved" : "rejected";
    return Response.json({ status: hold.decision });
  }
  const decideProposal = /^\/admin\/api\/trust\/proposals\/(\d+)\/decide$/.exec(path);
  if (decideProposal) {
    const p = st.proposals.find((x) => String(x.id) === decideProposal[1]);
    if (!p) return Response.json({ status: "not_found" }, { status: 404 });
    p.status = body.decision === "accept" ? "accepted" : "rejected";
    return Response.json({ id: p.id, status: p.status });
  }
  const decideRow = /^\/admin\/api\/write-gate\/rows\/(\d+)\/decide$/.exec(path);
  if (decideRow) {
    const hold = st.rowHolds.find((h) => String(h.id) === decideRow[1]);
    if (!hold) return Response.json({ status: "not_found" }, { status: 404 });
    hold.status = body.decision === "release" ? "released" : "dropped";
    return Response.json({ status: hold.status });
  }
  return null;
}

/** The member's own connector routes under /app: list, connect, sync and disconnect. */
async function memberRoute(request: Request, path: string, st: AutomationState): Promise<Response> {
  if (request.method === "GET") automation.memberLoads += 1;
  if (st.member.off !== null) return Response.json({ error: st.member.off }, { status: 403 });
  if (request.method === "GET" && path === "/app/api/connectors") return Response.json(st.member.connectors);
  const repos = /^\/app\/api\/connectors\/([^/]+)\/repos$/.exec(path);
  // Only her own GitHub accounts: any other id is not found.
  if (repos && !st.member.connectors.accounts.some((x) => x.id === repos[1] && x.provider === "github")) return Response.json({ error: "account_not_found" }, { status: 404 });
  if (repos && request.method === "GET") return Response.json(st.repos);
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  automation.posts.push({ path, body });
  if (path === "/app/api/connectors/connect") {
    return Response.json({ authorize_url: "https://accounts.example.test/o/oauth2/auth?state=member", expires_at: "2026-11-09T12:10:00Z" });
  }
  if (path === "/app/api/connectors/key") {
    const created = memberAccount({ id: "5d1e2f3a-4b5c-4d6e-8f9a-0b1c2d3e4f5a", provider: String(body.provider), services: [String(body.provider)], label: "erin-gh", enabled: false, last_success_at: null });
    st.member.connectors.accounts.push(created);
    return Response.json({ ok: true, reconnected: false, account: { id: created.id, label: created.label } });
  }
  if (repos) {
    const chosen = new Set(Array.isArray(body.repos) ? body.repos as string[] : []);
    st.repos.repos = st.repos.repos.map((r) => ({ ...r, selected: chosen.has(r.full_name) }));
    return Response.json({ ok: true, repos: [...chosen] });
  }
  const m = /^\/app\/api\/connectors\/([^/]+)\/(sync|disconnect)$/.exec(path);
  const a = m ? st.member.connectors.accounts.find((x) => x.id === m[1]) : undefined;
  if (!m || !a) return Response.json({ error: "account_not_found" }, { status: 404 });
  if (m[2] === "sync") {
    if (body.enabled === true && a.admin_disabled) return Response.json({ error: "admin_disabled" }, { status: 403 });
    a.enabled = body.enabled === true;
    return Response.json({ ok: true, enabled: a.enabled });
  }
  if (body.confirm !== a.label) return Response.json({ error: "confirm_mismatch" }, { status: 400 });
  a.status = "revoked";
  a.enabled = false;
  if (a.provider === "github") return Response.json({ ok: true, revoked: false, credential_kept: false, consent_urls: [["https://github.com", "settings", "personal-access-tokens"].join("/")] });
  return Response.json({ ok: true, revoked: true, credential_kept: false });
}
