// Shapes and readings for the Connections, Autonomy and Approvals pages.
// No DOM or React, so the root test runner can load it.
import { fmtDate, fmtInt, fmtUsd } from "./format.ts";

export type Tone = "ok" | "warn" | "error" | "idle";

export interface ConnectorNotice {
  kind: "needs_reconnect" | "mass_delete_held" | "items_held" | "identity_changed";
  detail: string;
  created_at: string;
}

/** What a mail account does with bulk mail no one known wrote: keep it unread by AI, or not save it. */
export type MailTiersSetting = "record" | "none";

export interface ConnectorAccountView {
  id: string;
  source_id: string;
  provider: string;
  services: string[];
  account_label: string;
  /** The member that connected it; null for the operator's. */
  member_id: string | null;
  /** That member's display name (its id when it has none); null for the operator's. */
  owner_name: string | null;
  status: "active" | "paused" | "needs_reconnect" | "revoked" | "error";
  status_reason: string | null;
  enabled: boolean;
  spend_cap_usd_daily: number;
  item_cap_daily: number;
  /** Paid fact extraction from this account's pages, and its own daily cap. */
  facts_extraction?: boolean;
  facts_cap_usd_daily?: number;
  /** Why this account never yields facts, even while its switch is on; absent from an older server. */
  facts_unavailable?: string | null;
  /** A mail account's bulk mail setting (absent on accounts without mail). */
  mail_tiers?: MailTiersSetting;
  /** A Gmail account's mail history in days (absent on others). */
  mail_history_days?: number;
  /** A contacts account (absent on others): whether the owner has seen what its first sync does. Nothing syncs before. */
  contacts_confirmed?: boolean;
  last_success_at: string | null;
  held_items: number;
  held_deletes: number;
  notices: ConnectorNotice[];
  /** `granted_at`: the last consent. */
  credential: { scopes: string[]; expires_at: string | null; granted_at: string } | null;
  last_run: AccountRunView | null;
  needs_reconnect: boolean;
  grant_expiry: GrantExpiryView | null;
}

export interface AccountRunView {
  status: "success" | "nothing_new" | "partial" | "auth_required" | "forbidden" | "skipped";
  stop_reason: string | null;
  at: string;
  http_status: number | null;
  error: string | null;
  items: number;
  pages_written: number;
  items_failed: number;
  /** Absent from a run recorded before these were kept. */
  pages_unchanged?: number;
  items_held?: number;
  items_skipped?: number;
  deletions_applied?: number;
  deletions_held?: number;
}

/** When a provider's test-mode grant ends (Google: 7 days after consent while the app is in Testing). */
export interface GrantExpiryView {
  granted_at: string;
  expires_at: string;
  days: number;
  state: "upcoming" | "lapsed";
  due_soon: boolean;
}

/** How far back a Gmail account's mail goes (GET …/mail-history). */
export interface MailHistoryState {
  choices: number[];
  days: number;
  /** Days a conversation is kept after its last message; null keeps it. */
  keep_days: number | null;
  /** The oldest day loaded so far; null before the first sync. */
  reached: string | null;
  loading: boolean;
  /** Nothing older can be added to this account. */
  fixed: boolean;
}

/** A count of older mail (POST …/mail-history/preview): what it has so far, or the whole of it. */
export type OlderMail =
  | { done: false; threads: number }
  | {
    done: true;
    threads: number;
    new_threads: number;
    est_embed_usd: number;
    truncated: boolean;
    /** Null when one of the account's daily limits is 0. */
    days_at_limits: number | null;
    /** Names what was counted; absent when the count was cut off, and nothing can start from it. */
    revision?: string;
  };

/** What a contacts account's first sync would do (POST …/contacts/preview). */
export interface ContactsLook {
  confirmed: boolean;
  contacts: number;
  would_create: number;
  would_update: number;
  would_link: number;
  ambiguous: number;
  failed: number;
  incomplete: boolean;
  truncated: boolean;
  plan_hash: string;
}

/** A calendar the account can read, as the picker lists it. */
export interface CalendarView {
  id: string;
  summary: string;
  primary: boolean;
  access_role: string;
  selected: boolean;
}

export interface CalendarsReport {
  calendars: CalendarView[];
  history_days: number;
}

/** The longest history window the server accepts, in days. */
export const MAX_HISTORY_DAYS = 3650;

export interface ChannelView {
  id: string;
  name: string;
  is_private: boolean;
  /** The bot was invited to it; only such a channel can sync. */
  is_member: boolean;
  selected: boolean;
}

export interface ChannelsReport {
  channels: ChannelView[];
  history_days: number;
  /** The account was granted private channels. */
  private_channels: boolean;
}

/** A SharePoint site the account can read, as the picker lists it. */
export interface SharepointSiteView {
  id: string;
  name: string;
  web_url: string | null;
  selected: boolean;
  /** False for a saved site the listing did not include: it stays selected until unticked. */
  listed?: boolean;
}

export interface SharepointSitesReport {
  sites: SharepointSiteView[];
  /** False when Microsoft lists more sites than the picker shows. */
  complete?: boolean;
}

/** The most SharePoint sites the server reads for one account. */
export const MAX_SHAREPOINT_SITES = 50;

export interface SharedDriveView {
  id: string;
  name: string;
  selected: boolean;
  /** False for a saved drive the listing did not include: it stays selected until unticked. */
  listed?: boolean;
}

export interface SharedDrivesReport {
  /** No list is saved: every shared drive the account is a member of is read. */
  all: boolean;
  drives: SharedDriveView[];
  /** False when Google lists more shared drives than the picker shows. */
  complete?: boolean;
}

/** The most Google shared drives the server reads for one account. */
export const MAX_SHARED_DRIVES = 200;

export interface DriveFolderView {
  id: string;
  name: string;
  excluded: boolean;
}

/** The folders under one parent of a Google Drive account, and every folder it leaves out. */
export interface DriveFoldersReport {
  parent: string;
  complete: boolean;
  folders: DriveFolderView[];
  excluded: string[];
  revision: number;
  max: number;
}

/** The account's last folder change and how many items its relist holds for confirmation. */
export interface DriveScopeReport {
  revision: number;
  excluded: string[];
  held: number;
  /** Which items are held; sent back with the confirm, which releases exactly those. */
  digest: string | null;
}

/** The longest Slack history window the server accepts, in days. */
export const MAX_SLACK_HISTORY_DAYS = 365;

export interface ConnectorProviderView {
  id: string;
  services: string[];
  service_kinds: Record<string, string[]>;
  auth: "oauth" | "api_key";
  /** The redirect a bring-your-own app must allow; null until MEMRAIN_PUBLIC_URL can receive one. */
  callback_uri: string | null;
  /** The tenant an app of this provider signs in to unless it names one; null when the provider has no tenants. */
  tenant_default: string | null;
  /** The provider's client secrets end on a date the owner can note with the app. */
  client_secret_ends?: boolean;
  /** Whether a disconnect can withdraw the grant at the provider. */
  can_revoke: boolean;
  /** The provider refused its OAuth app on a renewal; null when it did not, or the app was saved since. */
  client_rejected?: ClientRejectedView | null;
  /** The provider also takes a token the owner pastes (a Slack internal app's bot token). */
  pasted_token?: boolean;
  /** Services left unticked until the owner asks for them. */
  opt_in_services?: string[];
  /** Services connected on their own, never ticked beside another (a person's own Slack). */
  solo_services?: string[];
}

export interface ClientRejectedView {
  reason: "invalid_client";
  /** Microsoft's AADSTS number, when it sent one. */
  service_code: number | null;
  since: string;
  /** Until then the provider's accounts do not try again. */
  held_until: string;
}

export interface SourceView {
  id: string;
  kind: string;
  /** Collections mode only: the collection the source sits in, null for none. Absent before the switch. */
  collection_id?: string | null;
  /** Nobody but the owner reads it. Absent from an older server. */
  owner_only?: boolean;
}

/** A collection a source may be placed in (never a member's personal one). */
export interface CollectionChoiceView {
  id: string;
  display_name: string;
  visibility: string;
}

/** One reader a placement would widen: a credential (token by name, OAuth client, enrollment) or a member's own app. */
export interface GainingReader {
  kind: "token" | "client" | "enrollment" | "member";
  id: string;
  member: string | null;
  sources: string[];
}

/** The dry run of a placement: who gains, and the revision an apply sends back. */
export interface PlacementPreview {
  revision: number;
  known: boolean;
  gain: GainingReader[];
  lose: GainingReader[];
}

/** What a connect sends when the source sits in no collection: a collection and its preview's revision, or null to keep it private. */
export interface ConnectPlacementBody {
  collection_id: string | null;
  expected_revision?: number;
}

/** How a reader that gains a source is named in a preview list. */
export function gainingReaderLabel(r: GainingReader): string {
  if (r.kind === "member") return `${r.id}'s own Memrain app and chat`;
  const kind = r.kind === "token" ? "API key" : r.kind === "client" ? "app" : "member sign-in";
  return r.member === null ? `${r.id} (${kind})` : `${r.id} (${kind}, ${r.member}'s chat)`;
}

export interface OAuthClientView {
  provider: string;
  client_id: string;
  /** Who may sign in to the app; null is the provider's default. */
  tenant: string | null;
  /** The day its secret ends (YYYY-MM-DD), when the owner gave it; absent from an older server. */
  secret_ends_on?: string | null;
  updated_at: string;
}

export interface ConnectorsReport {
  enabled: boolean;
  reason: string | null;
  /** MEMRAIN_CONNECTORS_ENABLED itself; off with it on means the connector key is the problem. */
  switch_on?: boolean;
  kek_id: string | null;
  providers: ConnectorProviderView[];
  sources: SourceView[];
  /** Present once the brain reads through collections: the connect form then asks where a source in no collection goes. */
  access_model?: "collections";
  collections?: CollectionChoiceView[];
  /** One page of accounts: the operator's own first, then those members connected. */
  accounts: ConnectorAccountView[];
  /** Ask with it for the next page of accounts; null or absent on the last one. */
  next_cursor?: string | null;
  /** How many accounts in the whole list wait for the owner; absent from an older server. */
  attention_total?: number;
  clients: OAuthClientView[];
  /** The organization-wide approval of each provider that has one (Microsoft): null until it is given. Absent from an older server. */
  admin_consent?: Record<string, AdminConsentView | null>;
}

export interface AdminConsentView {
  /** The directory (tenant) id the administrator approved for. */
  tenant: string;
  at: string;
}

/** A provider's organization approval: undefined when the provider has none to give, null until it is given. */
export function adminConsentOf(report: Pick<ConnectorsReport, "admin_consent">, provider: string): AdminConsentView | null | undefined {
  const all = report.admin_consent;
  return all !== undefined && Object.hasOwn(all, provider) ? all[provider] ?? null : undefined;
}

/** The line the provider card shows once the organization approved the app. */
export function adminConsentLine(c: AdminConsentView, now = new Date()): string {
  return `Approved for organization ${c.tenant} on ${fmtDate(c.at, now)}`;
}

/** Who connected the account, as the Connections page names it. */
export function ownerText(a: Pick<ConnectorAccountView, "member_id" | "owner_name">): string {
  return a.member_id === null ? "you (owner)" : a.owner_name ?? a.member_id;
}

/** Accounts grouped by who connected them: the owner's first, then each member's, in list order. */
export function accountsByOwner<A extends Pick<ConnectorAccountView, "member_id" | "owner_name">>(accounts: readonly A[]): { key: string; owner: string; accounts: A[] }[] {
  const groups = new Map<string | null, A[]>();
  for (const a of [...accounts].sort((x, y) => Number(x.member_id !== null) - Number(y.member_id !== null))) {
    groups.set(a.member_id, [...(groups.get(a.member_id) ?? []), a]);
  }
  return [...groups.entries()].map(([member, list]) => ({ key: member ?? "", owner: ownerText(list[0]!), accounts: list }));
}

const USD_RE = /^\d{1,6}(?:\.\d{1,2})?$/;
const ITEMS_RE = /^\d{1,10}$/;
const MAX_ITEMS = 2_147_483_647;

/**
 * A daily cap pair as typed: dollars with at most two decimals and whole
 * items, both zero or more, as the server takes them. A string is what to
 * fix; otherwise the numbers.
 */
export function parseCaps(spendText: string, itemsText: string): { spend: number; items: number } | string {
  const spend = spendText.trim();
  const items = itemsText.trim();
  if (!USD_RE.test(spend)) return "Daily spend is an amount in dollars with at most two decimals, such as 0.50.";
  if (!ITEMS_RE.test(items) || Number(items) > MAX_ITEMS) return "Daily items is a whole number, 0 or more.";
  return { spend: Number(spend), items: Number(items) };
}

/** Only the caps that changed; empty when nothing did. */
export function capsChange(
  a: Pick<ConnectorAccountView, "spend_cap_usd_daily" | "item_cap_daily">,
  caps: { spend: number; items: number },
): { spend_cap_usd_daily?: number; item_cap_daily?: number } {
  return {
    ...(caps.spend === Number(a.spend_cap_usd_daily) ? {} : { spend_cap_usd_daily: caps.spend }),
    ...(caps.items === Number(a.item_cap_daily) ? {} : { item_cap_daily: caps.items }),
  };
}

/** An account's fact extraction as GET /admin/api/connectors/accounts/:id/facts reports it. */
export interface ConnectorFactsView {
  account_id: string;
  member_owned: boolean;
  facts_extraction: boolean;
  facts_cap_usd_daily: number;
  /** The account holds files: its documents are read, not messages. */
  documents: boolean;
  spend_cap_usd_daily: number;
  item_cap_daily: number;
  max_cap_usd: number;
  extraction_on: boolean;
  brain_daily_budget_usd: number | null;
  /** Why turning it on is refused right now, in the server's words; null when nothing stops it. */
  refusal: string | null;
  estimate: FactsEstimate;
}

export interface FactsEstimate {
  eligible_pages: number;
  est_usd_typical: number | null;
  est_usd_worst: number | null;
  model: string;
  pages_per_day_last7: number;
}

const FACTS_CAP_RE = /^\d{1,2}(?:\.\d{1,4})?$/;
const FACTS_MAX_CAP_USD = 20;

/** A fact extraction cap as typed: dollars above 0 and at most 20, to four decimals. A string is what to fix. */
export function parseFactsCap(text: string): number | string {
  const t = text.trim();
  const n = Number(t);
  if (!FACTS_CAP_RE.test(t) || !(n > 0) || n > FACTS_MAX_CAP_USD) {
    return `The daily limit is required: an amount above $0 and at most $${FACTS_MAX_CAP_USD}, such as 0.50.`;
  }
  return n;
}

/** Why an account can have no facts read, as a sentence; null when it can. */
export function factsUnavailable(a: Pick<ConnectorAccountView, "services" | "facts_unavailable">): string | null {
  if (!a.facts_unavailable) return null;
  return a.services.some((s) => s.includes("calendar"))
    ? "Calendar events are not read for facts. The events are still searchable."
    : `${a.facts_unavailable[0]!.toUpperCase()}${a.facts_unavailable.slice(1)}.`;
}

/** Whether fact extraction is on for an account, in a few words. A switch left on where nothing can be read is not "On". */
export function factsLine(a: Pick<ConnectorAccountView, "services" | "facts_extraction" | "facts_cap_usd_daily" | "facts_unavailable">): { on: boolean; text: string } {
  if (factsUnavailable(a) !== null) return { on: false, text: "Not available" };
  return a.facts_extraction === true
    ? { on: true, text: `On · up to ${fmtUsd(a.facts_cap_usd_daily ?? 0)} a day` }
    : { on: false, text: "Off" };
}

/** What reading an account's pages costs, and the most a cap lets it spend; `cap` null leaves the cap line out. */
export function factsPreviewLines(e: FactsEstimate, cap: number | null, item: "page" | "document" = "page"): string[] {
  const priced = e.est_usd_typical !== null && e.est_usd_worst !== null;
  const lines = [
    e.eligible_pages === 0
      ? `No ${item}s waiting.`
      : `${fmtInt(e.eligible_pages)} ${item}${e.eligible_pages === 1 ? "" : "s"} waiting.${priced ? ` Reading them all once costs about ${fmtUsd(e.est_usd_typical)} (at worst ${fmtUsd(e.est_usd_worst)}) on ${e.model}.` : ""}`,
    e.pages_per_day_last7 > 0 ? `About ${e.pages_per_day_last7} new ${item}s arrive a day.` : `No new ${item}s arrived in the last 7 days.`,
  ];
  if (cap !== null) {
    const days = priced && e.eligible_pages > 0 ? (e.est_usd_typical as number) / cap : null;
    const backlog = days === null ? "" : days < 1 ? " and reads the backlog in under a day" : ` and reads the backlog in about ${Number(days.toFixed(1))} days`;
    lines.push(`At ${fmtUsd(cap)} a day it spends at most ${fmtUsd(cap * 30)} a month${backlog}.`);
  }
  return lines;
}

export interface DataPreview {
  pages: number;
  chunks: number;
  facts: number;
  timeline_events: number;
  plan_hash: string;
}

const PROVIDER_LABELS: Record<string, string> = { google: "Google", fireflies: "Fireflies", microsoft: "Microsoft", slack: "Slack", github: "GitHub" };

/** A provider's display name; an id the panel does not know stays as it is. */
export function providerLabel(id: string): string {
  return Object.hasOwn(PROVIDER_LABELS, id) ? PROVIDER_LABELS[id]! : id;
}

const SERVICE_LABELS: Record<string, string> = {
  "google:calendar": "Google Calendar",
  "google:gmail": "Gmail",
  "google:drive": "Google Drive",
  "google:contacts": "Google Contacts",
  "microsoft:outlook_mail": "Outlook mail",
  "microsoft:outlook_calendar": "Outlook calendar",
  "microsoft:outlook_contacts": "Outlook contacts",
  "slack:slack": "Public channels",
  "slack:slack_private": "Private channels too",
  "slack:slack_user": "My own Slack instead (every conversation I am in, DMs included)",
  "microsoft:teams_chat": "Teams chats",
  "microsoft:teams_transcripts": "Teams meeting transcripts",
  "microsoft:onedrive": "OneDrive",
  "microsoft:sharepoint": "SharePoint libraries",
  "github:github": "Issues and pull requests",
};

/** A service as the owner knows it (Outlook mail, Gmail); an id the page does not know stays as it is. */
export function serviceLabel(provider: string, service: string): string {
  const key = `${provider}:${service}`;
  return Object.hasOwn(SERVICE_LABELS, key) ? SERVICE_LABELS[key]! : service;
}

const TEAMS_SERVICES: readonly string[] = ["teams_chat", "teams_transcripts"];

/**
 * The connect button's words. Teams is added to a Microsoft app on its own:
 * it asks for its own permissions, one of which an administrator consents to.
 */
export function connectButtonLabel(provider: string, services: readonly string[]): string {
  if (provider === "microsoft" && services.length > 0 && services.every((s) => TEAMS_SERVICES.includes(s))) return "Add Teams";
  // Files name exactly what the connect reads, so OneDrive is never taken for SharePoint.
  const files = addableOf(provider);
  if (services.length > 0 && services.every((s) => files.includes(s))) {
    return `Connect ${files.filter((s) => services.includes(s)).map((s) => shortServiceName(provider, s)).join(" and ")}`;
  }
  return `Connect ${providerLabel(provider)}`;
}

/**
 * The connect form's service groups: the files pair (OneDrive, SharePoint) is
 * its own group, ticked one or both, apart from the services that go into
 * other kinds of source.
 */
export function serviceGroups(p: Pick<ConnectorProviderView, "id" | "services">): Array<{ legend: string; services: string[] }> {
  const files = addableOf(p.id).filter((s) => p.services.includes(s));
  const rest = p.services.filter((s) => !files.includes(s));
  return [
    ...(rest.length > 0 ? [{ legend: "Read", services: rest }] : []),
    ...(files.length > 0 ? [{ legend: `Files (into a drive source): tick ${files.map((s) => shortServiceName(p.id, s)).join(", ")} or both`, services: files }] : []),
  ];
}

/** Says which file service a connect leaves out, while only one of the pair is ticked. */
export function driveChoiceNote(provider: string, services: readonly string[]): string | null {
  const files = addableOf(provider);
  const ticked = files.filter((s) => services.includes(s));
  if (ticked.length === 0 || ticked.length === files.length) return null;
  const left = files.filter((s) => !ticked.includes(s));
  const hint = left.map((s) => serviceHint(provider, s)).filter((h): h is string => h !== null)[0];
  const what = hint === undefined ? "" : ` to read ${hint.split(";")[0]}`;
  return `Reads ${ticked.map((s) => serviceLabel(provider, s)).join(", ")} only. Tick ${left.map((s) => serviceLabel(provider, s)).join(", ")} too${what}.`;
}

export type TenantChoice = "common" | "organizations" | "consumers" | "tenant";
const TENANT_AUDIENCES: readonly string[] = ["common", "organizations", "consumers"];
const TENANT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** The tenant picker's option for a saved tenant: one of the audiences, or a single directory. */
export function tenantChoice(tenant: string | null, fallback: string): TenantChoice {
  const t = tenant ?? fallback;
  return TENANT_AUDIENCES.includes(t) ? t as TenantChoice : "tenant";
}

/**
 * The tenant the form sends: the chosen audience, or the typed directory id
 * or domain in lower case. Null when the typed value is neither; the server
 * applies the same rule.
 */
export function tenantFromForm(choice: TenantChoice, typed: string): string | null {
  if (choice !== "tenant") return choice;
  const t = typed.trim().toLowerCase();
  if (TENANT_ID_RE.test(t)) return t;
  const labels = t.split(".");
  return t.length <= 253 && labels.length >= 2 && labels.every((l) => DOMAIN_LABEL_RE.test(l)) ? t : null;
}

/**
 * What a provider's refusal of its OAuth app means and how the owner fixes
 * it: a new secret for the same app, never a reconnect. Null when nothing
 * was refused.
 */
export function clientRejectedNote(provider: string, rejected: ClientRejectedView | null | undefined): string | null {
  if (!rejected) return null;
  const name = providerLabel(provider);
  const code = rejected.service_code === null ? rejected.reason : `${rejected.reason}, AADSTS${rejected.service_code}`;
  return `${name} refused your app when renewing access (${code}): its client secret has expired or is wrong, or the app was deleted. Create a new client secret for the app, then save it with the same client ID below, under Use your own OAuth app. `
    + `No reconnect is needed: every ${name} account syncs again once it is saved. Until then they try once an hour.`;
}

/**
 * Who can no longer sign in once a Microsoft app names `to` as its tenant:
 * an account that cannot sign in there can neither renew nor reconnect.
 */
export function tenantChangeEffect(to: string): string {
  const mixed = " To read a personal and a work account with one app, keep Work, school and personal accounts (common).";
  if (to === "common") return "Personal, work and school accounts can all sign in through common.";
  if (to === "organizations") {
    return "Personal Microsoft accounts (outlook.com, hotmail.com, live.com) cannot sign in through organizations: they stop syncing and cannot reconnect." + mixed;
  }
  if (to === "consumers") return "Work and school accounts cannot sign in through consumers: they stop syncing and cannot reconnect." + mixed;
  return `Only accounts of the directory ${to} can sign in: personal accounts and accounts of any other organization stop syncing and cannot reconnect.${mixed}`;
}

/**
 * What a disconnect cannot do for the owner: withdraw a consent the provider
 * gives the app no way to withdraw. Null when the disconnect revokes it.
 */
export function disconnectConsentNote(provider: string, canRevoke: boolean): string | null {
  if (canRevoke) return null;
  if (provider === "microsoft") {
    return "Microsoft gives Memrain no way to withdraw the consent you gave, so it stays listed until you remove it: for a personal "
      + "account at account.microsoft.com/privacy/app-access, for a work or school account at myapplications.microsoft.com (the app's "
      + "… menu, Manage your application, Revoke permissions). Consent your IT admin gave for the whole organization only the IT admin can remove.";
  }
  if (provider === "github") {
    return "A personal access token cannot be withdrawn from Memrain: the disconnect deletes Memrain's sealed copy. Delete the token itself "
      + `on GitHub, at ${GITHUB_TOKENS_URL}.`;
  }
  return `${providerLabel(provider)} gives Memrain no way to withdraw the consent you gave; remove it in the provider's own settings.`;
}

const GITHUB_TOKENS_URL = `${"https://github.com"}/settings/personal-access-tokens`;
/** Where GitHub makes a fine-grained token; the Connect GitHub button opens it in a new tab. */
export const GITHUB_TOKEN_URL = `${GITHUB_TOKENS_URL}/new`;

/** How a pasted-key provider's panel reads; GitHub's comes with a button to its own token page. */
export function keyPanelView(p: Pick<ConnectorProviderView, "id">): { label: string; connect: string; tokenUrl: string | null; submit: string; placeholder: string } {
  if (p.id === "github") {
    return { label: "GitHub fine-grained token", connect: "Connect GitHub", tokenUrl: GITHUB_TOKEN_URL, submit: "Save GitHub token", placeholder: "github_pat_…" };
  }
  const name = providerLabel(p.id);
  return { label: `${name} API key`, connect: `Connect ${name}`, tokenUrl: null, submit: `Connect ${name}`, placeholder: "" };
}

/** The repository picker is for the owner's own connected GitHub account, and needs connectors on to read the list. */
export function hasRepoPicker(a: ConnectorAccountView, connectorsOn: boolean): boolean {
  return connectorsOn && a.member_id === null && a.provider === "github" && a.status === "active";
}

export interface RepoView { full_name: string; private: boolean; archived: boolean; selected: boolean }
export interface ReposReport { repos: RepoView[]; complete: boolean; max: number; partial?: boolean }

/** How a repository reads in the picker: a private or archived one says so. */
export function repoLabel(r: Pick<RepoView, "full_name" | "private" | "archived">): string {
  const notes = [r.private ? "private" : null, r.archived ? "archived" : null].filter((n) => n !== null);
  return notes.length === 0 ? r.full_name : `${r.full_name} (${notes.join(", ")})`;
}

/** The provider's consent page, followed only when it is a plain https address. */
export function safeAuthorizeUrl(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
}

const DAY_MS = 86_400_000;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Why a run stopped that is a failure, not a cap, a pause or work left for later. */
const FAILED_STOPS: ReadonlySet<string> = new Set([
  "credentials_unavailable", "client_rejected", "forbidden", "fetch_failed", "source_outage", "items_failed", "deletions_failed", "listing_stalled", "run_failed",
]);

/** The last run failed and none finished clean for a day: one refused request between good runs is no failing sync. */
function syncFailing(a: ConnectorAccountView, now: number): boolean {
  if (!a.last_run?.stop_reason || !FAILED_STOPS.has(a.last_run.stop_reason)) return false;
  return a.last_success_at === null || now - Date.parse(a.last_success_at) > DAY_MS;
}

/** What the account's state means for the owner, and what it lets them do. */
export function accountView(a: ConnectorAccountView, now: number = Date.now()): {
  tone: Tone;
  label: string;
  canToggleSync: boolean;
  canReconnect: boolean;
  canDisconnect: boolean;
  canDeleteData: boolean;
  attention: string[];
} {
  const revokeFailed = a.status === "error" && a.status_reason === "revoke_failed";
  const disconnected = a.status === "revoked" || revokeFailed;
  const attention: string[] = [];
  if (a.contacts_confirmed === false && a.member_id === null && a.status === "active") attention.push("waits for your first look");
  if (a.held_deletes > 0) attention.push(`${plural(a.held_deletes, "deletion", "deletions")} held`);
  if (a.held_items > 0) attention.push(`${plural(a.held_items, "item", "items")} held`);
  const [tone, label]: [Tone, string] = a.status === "needs_reconnect" ? ["warn", "Needs reconnect"]
    : a.status === "revoked" ? ["idle", "Disconnected"]
    : revokeFailed ? ["error", "Disconnect not finished"]
    : a.status === "error" ? ["error", "Error"]
    : a.status === "paused" ? ["idle", "Paused"]
    : a.enabled && syncFailing(a, now) ? ["error", "Sync is not working"]
    : a.contacts_confirmed === false ? ["warn", "Not syncing yet"]
    : a.enabled ? ["ok", "Syncing"]
    : ["idle", "Connected, sync off"];
  return {
    tone,
    label,
    canToggleSync: !disconnected,
    canReconnect: a.status === "needs_reconnect",
    canDisconnect: a.status !== "revoked",
    canDeleteData: disconnected,
    attention,
  };
}

const RUN_STATUS: Record<AccountRunView["status"], string> = {
  success: "Done", nothing_new: "Nothing new", partial: "Stopped early", auth_required: "Needs reconnect", forbidden: "Access refused", skipped: "Did not run",
};

const STOP_REASONS: Record<string, string> = {
  connectors_disabled: "connected accounts are off",
  account_disabled: "sync is off",
  account_inactive: "the account is not active",
  settings_changed: "its settings changed, and the next sync uses the new ones",
  cancelled: "it was stopped, or another sync took over",
  locked: "another sync was already running",
  lock_lost: "another sync took over",
  cap_reached: "the daily spending limit was reached",
  item_cap_reached: "the daily item limit was reached",
  backfill_deferred: "older items wait for a later sync",
  credentials_unavailable: "the stored access could not be opened",
  needs_reconnect: "the account must be connected again",
  client_rejected: "the provider refused Memrain's app",
  forbidden: "the provider refused access",
  fetch_failed: "the provider did not answer",
  source_outage: "the provider had an outage",
  items_failed: "some items could not be saved",
  deletions_failed: "some deletions could not be made",
  page_limit: "the rest comes with the next sync",
  listing_stalled: "the file list keeps starting over at the same place, so some files are not read",
  paused: "it was paused",
  provider_cannot_sync: "this provider cannot sync here",
  run_failed: "the sync itself broke",
};

/** How the account's last sync run ended, what it read and why it stopped. */
export function lastRunText(run: AccountRunView | null): string {
  if (run === null) return "none yet";
  const why = [run.stop_reason !== null && Object.hasOwn(STOP_REASONS, run.stop_reason) ? STOP_REASONS[run.stop_reason]! : run.stop_reason, run.http_status !== null ? `HTTP ${run.http_status}` : null].filter((x) => x !== null);
  const parts = [`${fmtInt(run.items)} ${run.items === 1 ? "item" : "items"} read`, `${fmtInt(run.pages_written)} saved`];
  const more: Array<[number | undefined, string]> = [
    [run.pages_unchanged, "unchanged"],
    [run.items_failed, "failed"],
    [run.items_held, "held back"],
    [run.items_skipped, "skipped"],
    [run.deletions_applied, "deleted"],
    [run.deletions_held, "waiting for you to confirm the delete"],
  ];
  for (const [n, what] of more) if (n !== undefined && n > 0) parts.push(`${fmtInt(n)} ${what}`);
  return `${Object.hasOwn(RUN_STATUS, run.status) ? RUN_STATUS[run.status] : run.status}${why.length > 0 ? `: ${why.join(", ")}` : ""} · ${parts.join(", ")}${run.error ? `. The server said: ${run.error}` : ""}`;
}

/**
 * Microsoft refresh tokens live 90 days and replace themselves on every use
 * (learn.microsoft.com/entra/identity-platform/refresh-tokens), and Memrain
 * uses one only when a sync needs a fresh access token. A grant that syncs
 * never runs out; one whose sync is off ends 90 days after its last use.
 * The last use is estimated from the last consent and the last run that got
 * a token; a run may use an access token renewed up to about an hour before,
 * which is noise against 90 days.
 */
const IDLE_GRANT_DAYS = 90;
const IDLE_WARN_DAYS = 15;
/** Run outcomes that prove the run got an access token, so the grant was used. */
const USED_RUNS: ReadonlySet<string> = new Set(["success", "nothing_new", "partial", "forbidden"]);

function lastGrantUse(a: ConnectorAccountView): number {
  const used = [a.credential?.granted_at, a.last_success_at, a.last_run && USED_RUNS.has(a.last_run.status) ? a.last_run.at : null]
    .map((t) => (t ? Date.parse(t) : Number.NaN))
    .filter((t) => Number.isFinite(t));
  return used.length > 0 ? Math.max(...used) : Number.NaN;
}

function idleGrantNote(a: ConnectorAccountView, now: number): { warn: boolean; text: string } | null {
  if (a.credential === null || a.status === "revoked") return null;
  const used = lastGrantUse(a);
  if (!Number.isFinite(used)) return null;
  const ends = used + IDLE_GRANT_DAYS * DAY_MS;
  const dateOf = (t: number) => fmtDate(new Date(t).toISOString(), new Date(now));
  const day = dateOf(ends);
  const limit = `Microsoft ends access that goes unused for ${IDLE_GRANT_DAYS} days`;
  if (a.status === "needs_reconnect") {
    return now >= ends
      ? { warn: true, text: `${limit}, and this account was last used on ${dateOf(used)}. Reconnect to renew it.` }
      : null;
  }
  const soon = now >= ends - IDLE_WARN_DAYS * DAY_MS;
  // Sync on renews the grant, unless nothing runs (scheduler off, daemon paused): then it lapses all the same.
  if (a.enabled && a.status === "active" && !soon) return null;
  const why = !a.enabled ? "and sync is off"
    : a.status === "active" ? `and this account has not synced since ${dateOf(used)}`
    : "and this account is not syncing";
  return soon
    ? { warn: true, text: `Around ${day}: ${limit}, ${why}. Turn sync on or reconnect before then to renew it.` }
    : { warn: false, text: `Around ${day}: ${limit}, ${why}. Turn sync on to keep it renewed.` };
}

/**
 * What the owner should know about when a grant ends: a test-mode grant's
 * expected end (Google), or an idle grant's (Microsoft), or that either likely
 * ended the account's access. `warn` asks for action.
 */
export function grantNote(a: ConnectorAccountView, now: number = Date.now()): { warn: boolean; text: string } | null {
  if (a.provider === "microsoft") return idleGrantNote(a, now);
  const g = a.grant_expiry;
  if (g === null) return null;
  const day = fmtDate(g.expires_at, new Date(now));
  if (g.state === "lapsed") {
    return {
      warn: true,
      text: `${providerLabel(a.provider)} ends a grant ${g.days} days after consent while its OAuth app is in Testing, and this one was granted on ${fmtDate(g.granted_at, new Date(now))}. Reconnect, or publish the app to stop the weekly expiry.`,
    };
  }
  const base = `Around ${day} if the ${providerLabel(a.provider)} app is in Testing (${g.days} days after consent).`;
  return g.due_soon ? { warn: true, text: `${base} Reconnect before then to keep syncing, or publish the app.` } : { warn: false, text: base };
}

/** Each calendar provider's calendar service, whose accounts have calendars to pick. */
const CALENDAR_SERVICES: Readonly<Record<string, string>> = { google: "calendar", microsoft: "outlook_calendar" };

/** The calendar picker is for a connected Google or Outlook calendar account, and needs connectors on to read the list. */
export function hasCalendarPicker(a: ConnectorAccountView, connectorsOn: boolean): boolean {
  const service = Object.hasOwn(CALENDAR_SERVICES, a.provider) ? CALENDAR_SERVICES[a.provider]! : null;
  return connectorsOn && service !== null && a.services.includes(service) && a.status === "active";
}

/** The channel picker is for a connected Slack account, and needs connectors on to read the list. */
export function hasChannelPicker(a: ConnectorAccountView, connectorsOn: boolean): boolean {
  return connectorsOn && a.provider === "slack" && a.services.includes("slack") && a.status === "active";
}

/** The conversation picker is for the owner's own connected Slack (slack_user), and needs connectors on to read the list. */
export function hasConversationPicker(a: ConnectorAccountView, connectorsOn: boolean): boolean {
  return connectorsOn && a.provider === "slack" && a.services.includes("slack_user") && a.status === "active";
}

export interface ConversationView { id: string; name: string; kind: "channel" | "im" | "mpim"; private: boolean; excluded: boolean }
export interface ConversationsReport { conversations: ConversationView[]; complete: boolean }

/** How a conversation reads in the list: a DM or group DM says so, a private channel is marked. */
export function conversationLabel(c: Pick<ConversationView, "name" | "kind" | "private">): string {
  if (c.kind === "im") return `${c.name} (direct message)`;
  if (c.kind === "mpim") return `${c.name.replace(/^mpdm-/, "").replace(/-\d+$/, "").split("--").join(", ")} (group message)`;
  return `#${c.name}${c.private ? " (private)" : ""}`;
}

/** The site picker is for a connected Microsoft account with SharePoint, and needs connectors on to read the list. */
export function hasSitePicker(a: ConnectorAccountView, connectorsOn: boolean): boolean {
  return connectorsOn && a.provider === "microsoft" && a.services.includes("sharepoint") && a.status === "active";
}

export function hasSharedDrivePicker(a: ConnectorAccountView, connectorsOn: boolean): boolean {
  return connectorsOn && a.provider === "google" && a.services.includes("drive") && a.status === "active";
}

/**
 * The services that add to one account, one at a time, inside one source:
 * OneDrive (the owner's own files) and SharePoint (the company's sites).
 * Connecting another one keeps the ones the account reads.
 */
const ADDABLE_SERVICES: Readonly<Record<string, readonly string[]>> = { microsoft: ["onedrive", "sharepoint"] };

const SHORT_NAMES: Record<string, string> = { "microsoft:onedrive": "OneDrive", "microsoft:sharepoint": "SharePoint" };

function shortServiceName(provider: string, service: string): string {
  const key = `${provider}:${service}`;
  return Object.hasOwn(SHORT_NAMES, key) ? SHORT_NAMES[key]! : serviceLabel(provider, service);
}

const SERVICE_HINTS: Record<string, string> = {
  "microsoft:onedrive": "your own files",
  "microsoft:sharepoint": "your company's sites; you choose the sites after connecting",
};

function addableOf(provider: string): readonly string[] {
  return Object.hasOwn(ADDABLE_SERVICES, provider) ? ADDABLE_SERVICES[provider]! : [];
}

/** The services a connected account can add beside the ones it reads (OneDrive beside SharePoint). */
export function addableServices(a: ConnectorAccountView, connectorsOn: boolean): string[] {
  const group = addableOf(a.provider);
  if (!connectorsOn || a.status !== "active" || !group.some((s) => a.services.includes(s))) return [];
  return group.filter((s) => !a.services.includes(s));
}

/** The words of an account row's action that adds a service. */
export function addServiceLabel(provider: string, service: string): string {
  return `Add ${shortServiceName(provider, service)}`;
}

/** What a service reads, in a few words, where its name alone does not say. */
export function serviceHint(provider: string, service: string): string | null {
  const key = `${provider}:${service}`;
  return Object.hasOwn(SERVICE_HINTS, key) ? SERVICE_HINTS[key]! : null;
}

/**
 * The connect form's word on a source that already has an account of this
 * provider reading files: the same account signing in again adds the ticked
 * services to it and keeps what it reads.
 */
export function connectMergeNote(
  provider: string,
  services: readonly string[],
  sourceId: string,
  accounts: readonly ConnectorAccountView[],
): string | null {
  const group = addableOf(provider);
  if (!services.some((s) => group.includes(s))) return null;
  const held = accounts.filter((a) => a.provider === provider && a.source_id === sourceId && a.status !== "revoked" && a.services.some((s) => group.includes(s)));
  if (held.length === 0) return null;
  const names = held.map((a) => `${a.account_label} (${a.services.map((s) => serviceLabel(provider, s)).join(", ")})`).join("; ");
  return `This source already has ${names}. Signing in as that account adds the ticked services to it and keeps what it reads and the sites it lists; another account is added beside it.`;
}

/** The typed confirmation names the account exactly, surrounding spaces aside. */
export function confirmMatches(typed: string, accountLabel: string): boolean {
  return typed.trim() !== "" && typed.trim() === accountLabel;
}

type ServicePicker = Pick<ConnectorProviderView, "services" | "service_kinds" | "opt_in_services" | "solo_services">;

/** No one source can hold two of the services: they connect one at a time, a single choice. */
export function exclusiveServices(p: ServicePicker): boolean {
  return p.services.every((a, i) => p.services.slice(i + 1).every((b) => !shareKind(p, a, b)));
}

/** Whether one source kind can hold both services. */
function shareKind(p: ServicePicker, a: string, b: string): boolean {
  const kinds = p.service_kinds[b] ?? [];
  return (p.service_kinds[a] ?? []).some((k) => kinds.includes(k));
}

/** The services first offered: the first one, and every other one a source of its kind can hold too, unless it waits to be asked for. */
export function initialServices(p: ServicePicker): string[] {
  const first = p.services[0];
  const optIn = p.opt_in_services ?? [];
  const solo = p.solo_services ?? [];
  if (first !== undefined && solo.includes(first)) return [first];
  return first === undefined ? [] : p.services.filter((s) => shareKind(p, first, s) && (s === first || (!optIn.includes(s) && !solo.includes(s))));
}

/**
 * Switch a service on or off. Switching one on drops the chosen services no
 * source could hold with it (Gmail and Calendar go into sources of different
 * kinds), so the choice always leaves a source to pick.
 */
export function toggleService(p: ServicePicker, current: readonly string[], svc: string, on: boolean): string[] {
  if (!on) return current.filter((s) => s !== svc);
  // A service connected on its own (a person's own Slack) clears the others, and any other clears it.
  const solo = p.solo_services ?? [];
  if (solo.includes(svc)) return [svc];
  return p.services.filter((s) => s === svc || (current.includes(s) && shareKind(p, s, svc) && !solo.includes(s)));
}

/** Whether the chosen services are a person's own token, which is never pasted: the paste field is the app's bot token. */
export function soloChosen(p: Pick<ConnectorProviderView, "solo_services">, services: readonly string[]): boolean {
  return services.some((s) => (p.solo_services ?? []).includes(s));
}

/** The sources every chosen service may write into; `onlyMine`: a person's own messages go only where nobody else reads. */
export function sourcesFor(serviceKinds: Record<string, string[]>, services: readonly string[], sources: readonly SourceView[], onlyMine = false): SourceView[] {
  if (services.length === 0) return [];
  return sources.filter((s) => services.every((svc) => (serviceKinds[svc] ?? []).includes(s.kind)) && !(onlyMine && s.owner_only === false));
}

const CONNECT_ERRORS: Record<string, string> = {
  connectors_disabled: "Connectors are off or the connector key is missing.",
  unknown_provider: "That provider is not installed on this server.",
  unknown_service: "Choose at least one thing to read.",
  service_combination: "Connect your own Slack on its own, without the workspace's channels ticked.",
  source_not_owner_only: "Your own Slack reads your direct messages, so it goes only into a source that is only for you. Add a new one, or open Sharing, Access and make one only for you.",
  source_not_found: "That source no longer exists.",
  source_kind: "That source cannot hold this kind of data. Pick another source.",
  redirect_uri: "This brain has no https web address set, so the provider cannot send you back. Whoever runs the server sets it.",
  no_client: "No OAuth app is set up for this provider. Add your own client below.",
  invalid_tenant: "That is not a tenant. Use common, organizations, consumers, a directory ID (a GUID) or a domain such as contoso.onmicrosoft.com.",
  invalid_secret_ends_on: "That is not a day the secret can end on. Enter today or a later date.",
  secret_ends_unsupported: "This provider's client secrets do not end on a date.",
  tenant_unsupported: "This provider does not take a tenant. Save the app without one.",
  state_invalid: "The connect link was not recognised. Start again.",
  state_used: "That connect link was already used. Start again.",
  state_expired: "The connect link expired. Start again.",
  state_session: "The connect was started in another sign-in. Start again from this browser.",
  state_provider: "The connect was started for another provider. Start again.",
  provider_denied: "The provider refused access, or you cancelled. Nothing was connected.",
  code_missing: "The provider sent no authorization code. Start again.",
  token_exchange: "The provider refused the authorization code. Start again.",
  scope_mismatch: "The provider granted different access than Memrain asks for, so the grant was refused and returned.",
  scope_mismatch_not_revoked: "The provider granted different access than Memrain asks for. Nothing was saved. The grant was left in place, because another connected account of this provider may share it. Start again and allow every access listed.",
  identity: "Memrain could not read which account this is. Nothing was connected.",
  identity_not_revoked: "Memrain could not read which account this is. Nothing was saved. The grant was left in place, because another connected account may share it. Start again.",
  vault: "The connector key could not seal the credential. Check the key, then start again.",
  refresh_in_progress: "A sync is renewing this account's access. Try again in a minute.",
  member_source: "That source belongs to a member, so only that member connects accounts to it. Pick another source.",
  account_not_found: "That account no longer exists.",
  account_connected_elsewhere: "This account is already connected by someone else in this brain. Each person connects their own account.",
  confirm_mismatch: "The name you typed does not match the account.",
  still_connected: "Disconnect the account first, so a sync cannot write the pages back.",
  conflict: "The account's data changed since the preview. Review the new counts.",
  shared_owner: "Another account in this source writes pages under the same name, so they cannot be told apart. Remove that account first.",
  not_connected: "Reconnect the account before switching its sync on.",
  key_invalid: "That does not look like an API key. Copy the whole key from the provider and paste it again.",
  key_rejected: "The provider refused the key. Copy the current key from the provider and try again.",
  key_kind: "GitHub takes only a fine-grained token (github_pat_…). A classic token can write to your repositories, so it was not saved: make a fine-grained one with Connect GitHub.",
  unknown_repo: "A repository you ticked is no longer in GitHub's list for this token. Open the list again and choose again.",
  too_many_repos: "Too many repositories are ticked. Choose fewer and save again.",
  account_in_other_source: "This GitHub login is already connected in another source of this brain. Disconnect it there first, or pick that source.",
  provider_unavailable: "The provider could not be reached to check the key. Nothing was saved; try again in a minute.",
  delete_incomplete: "Deleting stopped part-way. Preview again and delete what is left.",
  admin_consent_required: "The account's organization lets only an administrator approve this app. Ask your Microsoft 365 admin to grant consent, then connect again.",
  service_not_granted: "Microsoft no longer grants a service this account already reads (its consent was withdrawn), so nothing was changed. Use Add OneDrive or Add SharePoint on the account's row: it asks again for every service the account reads.",
  invalid_source_id: "Pick a name with letters or numbers that does not start with “m-”.",
  source_exists: "A source already has that name. Pick another one.",
  stale_plan: "The contacts changed since you looked. Check the new numbers, then start.",
  account_changed: "This account changed since you looked, so nothing was started. Check the numbers again, then start.",
  history_fixed: "Older mail cannot be added to this account: it was connected before Memrain recorded how far back it had read.",
  count_replaced: "This count was stopped because another one started for the same account. Count again.",
  keep_too_short: "How long mail is kept changed since you looked, so nothing was started. Check the new numbers, then start.",
  incomplete: "Some contacts could not be read, so nothing was started. Try again later.",
  too_many: "This address book is too long to check in one go, so nothing was started.",
  identity_mismatch: "You signed in with a different account than the one this row belongs to (a personal and a work Microsoft account can even share one address). Nothing was changed. Choose Reconnect again and pick the account named on the row (for Microsoft: Personal account, or Work or school account).",
  consent_declined: "Microsoft says the access was not granted. If you chose Cancel, connect again (or choose Approve for my organization again) and choose Accept. If you asked an administrator to approve the app, wait until IT has approved it, then choose Connect again.",
  tenant_mismatch: "Microsoft approved another organization than the one this app is registered for, so nothing was recorded. Sign in with an administrator of the app's own organization and approve again.",
  collection_required: "This source is in no collection. Choose one, or Keep private, before connecting.",
  revision_required: "Check who gains access first, then connect.",
  revision_conflict: "Who reads the brain changed since you checked. Nothing was connected. Check who gains access again.",
  placement_changed: "Who reads the brain changed after you approved where this source goes, so nothing was connected. Check who gains access again and connect again.",
  refused: "That source cannot go into that collection. Pick another collection, or keep it private.",
  preview_unknown: "Memrain could not work out who would gain access, so nothing was changed. Try again.",
  access_model_legacy: "Collections take effect after the switch. Nothing was changed.",
};

/** Why an organization approval could not start: an app that signs in personal accounts only has no organization to approve for. */
export function adminConsentErrorCopy(code: string, fallback?: string): string {
  if (code === "invalid_tenant") {
    return "Your Microsoft app is set to personal accounts only, or to a tenant Memrain cannot read, so it cannot be approved for an organization. Under Use your own OAuth app, choose work or school accounts or one organization.";
  }
  return connectorErrorCopy(code, fallback);
}

/** Copy for an error code the connector routes answer; unknown codes get the fallback, never the code itself. */
export function connectorErrorCopy(code: string, fallback = "The connect did not finish. Start again."): string {
  return Object.hasOwn(CONNECT_ERRORS, code) ? CONNECT_ERRORS[code]! : fallback;
}

/** The outcome a finished connect left in the page's query string, if any. */
export function connectOutcome(search: string): { ok: boolean; message: string } | null {
  const q = new URLSearchParams(search);
  if (q.get("connector") === "admin_consent") {
    return { ok: true, message: "Memrain is approved for your organization. You can now connect Teams and SharePoint." };
  }
  if (q.get("connector") === "reconnected") {
    return { ok: true, message: "Account reconnected. Its pages and sync position were kept, and its sync stays on or off as it was." };
  }
  if (q.get("connector") === "connected") {
    const connected = "Account connected. Sync stays off until you switch it on.";
    if (q.get("connector_note") !== "no_address") return { ok: true, message: connected };
    return {
      ok: true,
      message: `${connected} Microsoft gave no email address for this account (it signs in with a phone number), so it is listed under its sign-in name or ID, `
        + "and mail and invitations cannot be told apart as its own.",
    };
  }
  const err = q.get("connector_error");
  if (err !== null) return { ok: false, message: connectorErrorCopy(err) };
  return null;
}

export interface PauseInfo {
  by: string | null;
  reason: string | null;
  at: string | null;
}

export interface DaemonView {
  name: string;
  enabled: boolean;
  env_disabled: boolean;
  paused: PauseInfo | null;
  last_outcome: string | null;
  consecutive_failures: number;
}

export interface DaemonRow extends DaemonView {
  kind: string;
  schedule: string;
  lane: string;
  paid: boolean;
  next_window: string | null;
  last_window: string | null;
  last_run_at: string | null;
  sources: Array<{ source_id: string; enabled: boolean | null; paused: PauseInfo | null }>;
}

export interface DaemonsReport {
  scheduler: {
    enabled_here: boolean;
    leader: { holder: string; tick_age_s: number | null; live: boolean } | null;
  };
  paused_all: PauseInfo | null;
  daemons: DaemonRow[];
}

const DAEMON_LABELS: Record<string, string> = {
  cycle: "Regular upkeep",
  connector_sync: "Sync connected accounts",
  loops_sweep: "Find mail waiting for your reply",
  loops_reply_judge: "Close what needs no answer",
  loops_extract: "Find promises and to-dos in mail and conversations",
  notifications: "Send alerts",
  digest: "Morning digest",
  dedupe_auto: "Merge duplicate people",
  folder_sync: "Sync watched folders",
  published_works: "Fetch your published works",
};

/** A background task's plain name; its id (shown beside it in an info tip) when it has none. */
export function daemonLabel(name: string): string {
  return Object.hasOwn(DAEMON_LABELS, name) ? DAEMON_LABELS[name]! : name;
}

/** A failure streak this long reads as failing (the scheduler auto-pauses at five). */
const FAILING_AFTER = 3;

/** How one daemon reads at a glance; a brain-wide pause wins over its own state. */
export function daemonView(d: DaemonView, pausedAll: PauseInfo | null): { tone: Tone; label: string } {
  if (d.env_disabled) return { tone: "idle", label: "Off on the server" };
  if (!d.enabled) return { tone: "idle", label: "Off" };
  if (pausedAll) return { tone: "warn", label: "Paused (all background tasks)" };
  if (d.paused) return { tone: "warn", label: d.paused.by ? `Paused by ${d.paused.by === "operator" ? "you" : d.paused.by}` : "Paused" };
  if (d.consecutive_failures >= FAILING_AFTER) return { tone: "error", label: `Failing (${d.consecutive_failures} in a row)` };
  return { tone: "ok", label: "On" };
}

export interface PausedSpendPath {
  path: string;
  reason: string;
  model: string | null;
  heldUsd: number | null;
  actualUsd: number | null;
  pausedAt: string;
}

export interface WriteGateHold {
  id: number;
  source_id: string;
  document_id: string;
  target_ref: string;
  origin: "external" | "agent";
  families: string[];
  detector_version: string;
  excerpt: string;
  /** Set when the text belongs to a member alone and was left out. */
  withheld?: string;
  created_at: string;
  decision: "approved" | "rejected" | "superseded" | null;
  decided_at: string | null;
  decided_by: string | null;
  current: boolean;
}

export type HoldDecisionStatus = "approved" | "rejected" | "stale" | "already_decided" | "not_found";

/** What a write-gate decision did, in one sentence. */
export function decisionMessage(status: HoldDecisionStatus): string {
  switch (status) {
    case "approved": return "Saved: the document is released into search, still marked as outside text.";
    case "rejected": return "Kept out: the document stays hidden from search.";
    case "stale": return "The document changed since it was held, so nothing was released. The new text is assessed on its own.";
    case "already_decided": return "Someone already decided this one.";
    case "not_found": return "This item no longer exists.";
  }
}

/** A fact, take or timeline entry the write gate held instead of storing. */
export interface WriteGateRowHold {
  id: number;
  kind: "fact" | "take" | "timeline";
  source_id: string;
  slug: string;
  origin: "external" | "agent";
  families: string[];
  payload: Record<string, unknown>;
  /** Set when the text belongs to a member alone and was left out. */
  withheld?: string;
  status: "held" | "released" | "dropped";
  seen_count: number;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

export type RowHoldDecisionStatus = "released" | "dropped" | "already_decided" | "not_found";

/** What a held-row decision did, in one sentence; `share` for a member's request to share a private fact. */
export function rowDecisionMessage(status: RowHoldDecisionStatus, share = false): string {
  switch (status) {
    case "released": return share ? "Shared: a copy is stored in the shared source." : "Saved as written, still marked as text to be careful with.";
    case "dropped": return share ? "Kept private: nothing was shared." : "Deleted: it stays out of memory.";
    case "already_decided": return "Someone already decided this entry.";
    case "not_found": return "This item no longer exists.";
  }
}

/** A person named in the owner's mail or chats who has no page yet (GET /admin/api/review/people). */
export interface PersonCandidate { slug: string; name: string; mentions: number }
export interface PeopleReview {
  enabled: boolean;
  /** Why no page can be written now, even for someone approved; null when nothing stands in the way. */
  blocked: "no_source" | "daily_limit" | null;
  people: PersonCandidate[];
  next_cursor: string | null;
  /** The list was counted anew since the page before: load it from the start. */
  expired?: true;
}

export type PersonDecisionStatus = "approved" | "rejected" | "already_decided" | "has_page" | "not_found";

/** What an answer about a person did, in one or two sentences. */
export function personDecisionMessage(status: PersonDecisionStatus, blocked: PeopleReview["blocked"] = null): string {
  switch (status) {
    case "approved":
      return blocked === "no_source" ? "Approved, but no page can be written yet: choose the source to save them in first."
        : blocked === "daily_limit" ? "Approved. Today's money for these pages is used up, so the page waits for another day."
        : "Approved for upkeep.";
    case "rejected": return "No page: Memrain will not ask about this person again.";
    case "already_decided": return "This person was already decided, so nothing was changed. The list is up to date now.";
    case "has_page": return "This person has a page by now, so nothing was changed. The list is up to date now.";
    case "not_found": return "This person is no longer on the list, so nothing was changed. The list is up to date now.";
  }
}

/** Two links of one page that can hardly both hold (GET /admin/api/review/links). */
export interface LinkConflict { id: number; subject_slug: string; link_type: string; a_slug: string; b_slug: string; confidence: number; created_at: string }
export interface LinksReview { enabled: boolean; links: LinkConflict[] }

/** A lower-tier write that would have replaced or forgotten a more trusted fact or value. */
export interface TrustProposal {
  id: number;
  /** `forget`: a less trusted credential asked to forget the fact; there is no new fact. */
  action: "supersede_fact" | "forget";
  guard: "conflict" | "replaces" | "ontology" | "remote_forget";
  source_id: string;
  entity_slug: string | null;
  dimension: string | null;
  target_id: number;
  related_id: number | null;
  old_tier: string;
  new_tier: string;
  old_fact: string | null;
  new_fact: string | null;
  status: "pending" | "accepted" | "rejected" | "stale";
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

export type TrustDecisionStatus = "accepted" | "rejected" | "stale" | "already_decided" | "not_found";

/** What a trust-proposal decision did, in one sentence. */
export function trustDecisionMessage(status: TrustDecisionStatus): string {
  switch (status) {
    case "accepted": return "Accepted: the change it asked for is applied.";
    case "rejected": return "Kept: the more trusted fact stays.";
    case "stale": return "A fact it names changed since, so nothing was applied.";
    case "already_decided": return "Someone already decided this one.";
    case "not_found": return "This item no longer exists.";
  }
}

/** The held entry's main text and its detail, whatever its kind. */
export function rowHoldText(h: WriteGateRowHold): { text: string; detail: string } {
  const s = (k: string) => (typeof h.payload[k] === "string" ? h.payload[k] as string : "");
  return { text: s("fact") || s("claim_text") || s("event"), detail: s("detail") || s("context") };
}

/**
 * The member who asked to share one of their private facts with the team
 * (core/member-fact-share.ts), or null for any other held row. Releasing
 * stores a copy in the shared source; the member's own fact stays private.
 */
export function memberShareOf(h: Pick<WriteGateRowHold, "families" | "payload">): string | null {
  if (!h.families.includes("member_share")) return null;
  const by = h.payload["written_by_principal"];
  return typeof by === "string" && by.startsWith("member:") ? by.slice("member:".length) : null;
}

/**
 * What a delete-everything did. Pages edited after the preview are kept, not
 * deleted, so the run is not done until the owner previews them again.
 */
export function deleteOutcome(r: { deleted: number; changed: number }, accountLabel: string): { done: boolean; message: string } {
  const deleted = `Deleted ${fmtInt(r.deleted)} ${r.deleted === 1 ? "page" : "pages"} from ${accountLabel}.`;
  if (r.changed === 0) return { done: true, message: deleted };
  const kept = r.changed === 1
    ? "1 page changed after the preview and was kept: preview again to review it."
    : `${fmtInt(r.changed)} pages changed after the preview and were kept: preview again to review them.`;
  return { done: false, message: `${deleted} ${kept}` };
}

/** One inbound webhook URL's state (GET /admin/api/webhooks); the token itself is never listed. */
export interface WebhookStatusView {
  integration: string;
  state: "none" | "active" | "revoked";
  source_id: string | null;
  created_at: string | null;
  rotated_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  previous_valid_until: string | null;
}

export interface WebhooksReport {
  webhooks: WebhookStatusView[];
  /** Only the sources a webhook may write into; the server filters them. */
  sources: SourceView[];
  /** The source to offer first: the owner's own, else the fullest of the allowed ones. */
  preferred_source_id: string | null;
  rotate_overlap_seconds: number;
}

/** One VoiceNotes event's job (GET /admin/api/webhooks/voicenotes/events): codes and slugs only. */
export interface VoicenotesEventView {
  job_id: string;
  state: "queued" | "filed" | "held" | "skipped" | "failed";
  event: string | null;
  slug: string | null;
  search_quarantined?: boolean;
  held_reason?: string | null;
  has_approval?: boolean;
  error_code: string | null;
  created_at: string;
  finished_at: string | null;
}

const HELD_REASONS: Record<string, string> = {
  authored_edit: "someone edited the page by hand, so the webhook leaves it alone",
  unproven_fences: "its fenced sections could not be carried over safely",
};

/**
 * What the card says about one event, and where it links: to the place the
 * owner can act. A filed note goes to its page; one held out of search goes to
 * its Approvals item when the write gate opened one, else to the page, whose
 * quarantine is cleared with `memrain quarantine clear`; a page write that was
 * held goes to its Approvals item if any, else to the job with the reason; a
 * failure goes to the VoiceNotes jobs on Jobs Watch. A URL that took an event
 * is not proof a note was filed; the job's outcome is.
 */
export function voicenotesEventLine(e: VoicenotesEventView): { text: string; tone: "ok" | "error" | "pending"; href: string | null; at: string } {
  const at = e.finished_at ?? e.created_at;
  const jobs = "#jobs/webhook_voicenotes";
  const page = e.slug ? `#page/${encodeURIComponent(e.slug)}` : null;
  if (e.state === "filed" && e.search_quarantined) {
    return e.has_approval
      ? { text: `Filed as ${e.slug ?? "a page"}, held out of search: approve or reject it on Approvals`, tone: "pending", href: "#approvals", at }
      : { text: `Filed as ${e.slug ?? "a page"}, held out of search by a safety check. Read the page; whoever runs the server can let it back in`, tone: "pending", href: page, at };
  }
  if (e.state === "filed") return { text: `Filed as ${e.slug ?? "a page"}`, tone: "ok", href: page, at };
  if (e.state === "held") {
    if (e.has_approval) return { text: "Not filed: held for review, approve or reject it on Approvals", tone: "pending", href: "#approvals", at };
    const why = (e.held_reason && HELD_REASONS[e.held_reason]) ?? "the page write was held";
    return { text: `Not filed: ${why}; the job has the details`, tone: "pending", href: jobs, at };
  }
  if (e.state === "skipped") return { text: "Skipped: a newer event is already filed", tone: "ok", href: e.slug ? `#page/${encodeURIComponent(e.slug)}` : null, at };
  if (e.state === "failed") return { text: `Failed: ${e.error_code ?? "error"}`, tone: "error", href: jobs, at };
  return { text: "Queued, not written yet", tone: "pending", href: jobs, at };
}

/** Source kinds a webhook may write into; mirrors WEBHOOK_TARGET_KINDS on the server. */
export const WEBHOOK_TARGET_KINDS: readonly string[] = ["vault", "memory", "other"];

/**
 * The ids the webhook source picker offers, and the one it selects: a
 * connector or sync source is never offered, even from an older server.
 * `picked` wins while it is offered, then the server's preference, then the first.
 */
export function webhookSourceChoices(
  sources: readonly SourceView[],
  preferred: string | null,
  picked: string,
): { ids: string[]; chosen: string } {
  const ids = sources.filter((s) => WEBHOOK_TARGET_KINDS.includes(s.kind)).map((s) => s.id);
  const chosen = ids.includes(picked) ? picked : preferred !== null && ids.includes(preferred) ? preferred : ids[0] ?? "";
  return { ids, chosen };
}

/** A freshly minted URL: `url` when the server knows its public address, else `path` for this origin. */
export interface WebhookUrlResult {
  ok: true;
  url: string | null;
  path: string;
  status: WebhookStatusView;
}

/** The Telegram bot's state (GET /admin/api/telegram); the token itself is never returned. */
export interface TelegramBotView {
  configured: boolean;
  bot_username: string | null;
  enabled: boolean;
  notify: boolean;
  connected: boolean;
  connected_at: string | null;
  last_update_at: string | null;
  last_error: string | null;
}

/** A linked chat; `member_id` null is the owner's own. */
/**
 * One linked chat. A member's chat carries only its holder and state unless
 * the owner reads members' data (`access.owner_reads_members`).
 */
export interface TelegramChatView {
  link_id: string;
  state: "unconfirmed" | "approved";
  member_id: string | null;
  member_name: string | null;
  chat_id?: string;
  label?: string;
  requested_at?: string;
  /** Null on an unconfirmed chat from before people linked their own chats: it waits until the owner decides. */
  confirm_expires_at?: string | null;
  approved_at?: string | null;
  last_message_at?: string | null;
  /** The owner's unconfirmed chat from before the bot sent a number: confirmed without one. */
  legacy?: boolean;
}

/** Telegram's own view of the webhook (getWebhookInfo); the live URL itself is never sent. */
export interface TelegramWebhookView {
  state: "ok" | "missing" | "elsewhere" | "unknown";
  other_host: string | null;
  pending_update_count: number | null;
  last_error_at: string | null;
  last_error_message: string | null;
  error: string | null;
  checked_at: string;
}

/**
 * The card's connection badge. Connected only when Telegram itself confirms
 * the webhook delivers here; a check that could not run is its own state.
 */
export function telegramConnection(bot: Pick<TelegramBotView, "configured" | "connected">, webhook: TelegramWebhookView | null):
  "none" | "not_connected" | "connected" | "drifted" | "check_failed" {
  if (!bot.configured) return "none";
  if (!bot.connected) return "not_connected";
  if (webhook === null || webhook.state === "unknown") return "check_failed";
  return webhook.state === "ok" ? "connected" : "drifted";
}

/** GET /admin/api/email: whether email can send and what is missing; never the password. */
export interface EmailReport {
  ready: boolean;
  problems: string[];
  vault: { ready: true } | { ready: false; reason: string };
  password: { set: boolean; stale: boolean; updated_at: string | null };
  needs_password: boolean;
  owner_email: string | null;
  unsubscribe_links: boolean;
}

export interface TelegramReport {
  bot: TelegramBotView;
  webhook: TelegramWebhookView | null;
  /** The first page of chats, the owner's first; `chats_next_cursor` fetches the next (GET …/telegram/chats). */
  chats: TelegramChatView[];
  chats_total: number;
  chats_next_cursor: string | null;
  vault: { ready: boolean; reason: string | null };
  public_url: boolean;
}

