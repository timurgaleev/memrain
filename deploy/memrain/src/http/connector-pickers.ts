/**
 * The pickers of what a connected account reads: calendars, Slack channels and
 * conversations, SharePoint sites and GitHub repositories, for the admin's
 * Connections page (admin-connectors.ts). Google Drive's are in
 * connector-drive-pickers.ts.
 *
 * Each takes an account its caller already checked, and
 * `save`: null lists what the account can read and what it reads now, a body
 * saves the choice. A choice is checked against the provider's own list, asked
 * for with the account's own credential, and saved on the account's row as
 * `by` locked it (saveList).
 */
import { setAccountConfig, type ConnectorAccount } from "../core/connectors/accounts.ts";
import type { ConnectorClient, FetchFn } from "../core/connectors/client.ts";
import { parseRepoRef } from "../core/connectors/github.ts";
import { githubMaxRepos, listGithubRepos, type GithubRepoList } from "../core/connectors/github-account.ts";
import {
  GOOGLE_CALENDAR_SERVICE,
  listGoogleCalendars,
  MAX_CALENDARS,
  selectedCalendars,
  type GoogleCalendarEntry,
} from "../core/connectors/google/calendar.ts";
import { listOutlookCalendars, OUTLOOK_CALENDAR_SERVICE } from "../core/connectors/microsoft/calendar.ts";
import { isSharepointSiteId, listSharepointSites, MAX_SITES, SHAREPOINT_SERVICE, type SharepointSiteEntry } from "../core/connectors/microsoft/drive.ts";
import { ownAddresses } from "../core/connectors/model.ts";
import type { ProviderRegistry } from "../core/connectors/providers.ts";
import { REPO_LIST_DEADLINE_MS, type RepoListCache } from "../core/connectors/repo-list-cache.ts";
import { connectorRuntime, toSyncAccount } from "../core/connectors/runtime.ts";
import {
  isSlackConversationId,
  isSlackUserAccount,
  knownSlackName,
  MAX_SLACK_CHANNELS,
  MAX_SLACK_CONVERSATIONS,
  readsConversation,
  selectedChannels,
  SLACK_PRIVATE_SERVICE,
  SLACK_SERVICE,
  slackTeamOf,
} from "../core/connectors/slack/adapter.ts";
import { listChannels, userConversations, type SlackChannelEntry } from "../core/connectors/slack/api.ts";
import { ReauthRequiredError } from "../core/connectors/types.ts";
import type { ConnectorsStatus, Kek } from "../core/connectors/vault.ts";
import type { Storage } from "../core/storage.ts";
import type { RateLimiter } from "../mcp/rate_limit.ts";
import { ACCOUNT_NOT_FOUND, type AccountActor } from "./connector-account-actions.ts";

/** What the pickers and the other actions on one account need. */
export interface PickerDeps {
  storage: Storage;
  status: () => ConnectorsStatus;
  /** The loaded connector key, or null; read only when `status().enabled`. */
  kek: () => Kek | null;
  providers: ProviderRegistry;
  fetch?: FetchFn;
  env?: NodeJS.ProcessEnv;
  /** Remembers each account's SharePoint site listing for a while; without one every picker load asks Graph again. */
  siteCache?: SiteListCache;
  /** Shares and remembers each GitHub account's repository listing for a while. */
  repoCache?: RepoListCache;
  /** How often an account's mail history is counted anew (connector-history.ts has the default). */
  countLimiter?: RateLimiter;
}

/** Null lists; otherwise the body to save, null when it could not be read, and who saves it. */
export type PickerSave = { body: Record<string, unknown> | null; by: AccountActor } | null;

const SITE_CACHE_TTL_MS = 10 * 60_000;
const SITE_CACHE_MAX = 1000;

/**
 * Each account's SharePoint site listing, kept SITE_CACHE_TTL_MS: Graph's
 * site search is the costly call of the picker and is shared by every
 * account of the organization, so loading and saving the picker asks it once.
 * A sync never lists sites (microsoft/drive.ts reads only the saved ones).
 */
export class SiteListCache {
  private readonly entries = new Map<string, { at: number; value: { sites: SharepointSiteEntry[]; complete: boolean } }>();

  constructor(private readonly now: () => number = Date.now) {}

  get(accountId: string): { sites: SharepointSiteEntry[]; complete: boolean } | null {
    const hit = this.entries.get(accountId);
    if (hit === undefined) return null;
    if (this.now() - hit.at < SITE_CACHE_TTL_MS) return hit.value;
    this.entries.delete(accountId);
    return null;
  }

  set(accountId: string, value: { sites: SharepointSiteEntry[]; complete: boolean }): void {
    this.entries.delete(accountId);
    this.entries.set(accountId, { at: this.now(), value });
    while (this.entries.size > SITE_CACHE_MAX) this.entries.delete(this.entries.keys().next().value!);
  }

  /** A disconnected or reconnected account lists its sites afresh. */
  forget(accountId: string): void {
    this.entries.delete(accountId);
  }
}

/** The process's site listings. */
export const sharedSiteListCache = new SiteListCache();

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/**
 * Save what `choose` makes of the account's row, once `by` locked it, as the
 * list `config[setting]`. The audit row says how many it named before and
 * after, never which.
 */
async function saveList(
  account: ConnectorAccount, deps: PickerDeps, by: AccountActor, setting: string, choose: (before: ConnectorAccount) => string[] | Response,
): Promise<string[] | Response> {
  return deps.storage.engine().transaction(async (tx) => {
    const before = await by.lock(tx);
    if (before === null) return json(ACCOUNT_NOT_FOUND, 404);
    const next = choose(before);
    if (next instanceof Response) return next;
    await setAccountConfig(tx, account.id, { [setting]: next });
    const saved = before.config[setting];
    await by.audit(tx, { setting, from: Array.isArray(saved) ? saved.length : 0, to: next.length });
    return next;
  });
}

/** How each calendar provider lists the calendars an account can read. */
const CALENDAR_LISTS: Readonly<Record<string, { service: string; name: string; list: (client: ConnectorClient, own: readonly string[]) => Promise<GoogleCalendarEntry[]> }>> = {
  google: { service: GOOGLE_CALENDAR_SERVICE, name: "Google", list: (client) => listGoogleCalendars(client) },
  microsoft: { service: OUTLOOK_CALENDAR_SERVICE, name: "Microsoft", list: listOutlookCalendars },
};

/** The calendars a calendar account can read, fetched with its own credential. */
async function readableCalendars(account: ConnectorAccount, deps: PickerDeps): Promise<GoogleCalendarEntry[]> {
  const runtime = connectorRuntime(deps.storage, {
    kek: deps.kek()!, providers: deps.providers, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.env ? { env: deps.env } : {}),
  });
  const sync = toSyncAccount(account);
  const wiring = runtime.depsFor(sync);
  const client = wiring.client(sync, await wiring.tokenSource(sync, () => {}));
  return CALENDAR_LISTS[account.provider]!.list(client, ownAddresses(account.account_label, account.config));
}

/**
 * The calendar picker: lists what the account can read and what syncs, or
 * saves `calendars` (ids the provider lists for the account; primary always
 * syncs and is not stored) into the account's config.
 */
export async function calendarPicker(account: ConnectorAccount, deps: PickerDeps, save: PickerSave): Promise<Response> {
  const calendarProvider = Object.hasOwn(CALENDAR_LISTS, account.provider) ? CALENDAR_LISTS[account.provider]! : null;
  if (calendarProvider === null || !account.services.includes(calendarProvider.service) || !deps.providers.get(account.provider)) {
    return json({ error: "no_calendars", message: "Only a Google or Outlook calendar account has calendars to pick." }, 400);
  }
  if (account.status !== "active") return json({ error: "not_connected", message: "Reconnect the account before picking its calendars." }, 409);

  const body = save?.body ?? null;
  if (save !== null) {
    if (!body) return json({ error: "invalid body" }, 400);
    if (body.calendars !== undefined && (!Array.isArray(body.calendars) || !body.calendars.every((c) => typeof c === "string"))) {
      return json({ error: "calendars must be a list of calendar ids" }, 400);
    }
  }

  let listed: GoogleCalendarEntry[];
  try {
    listed = await readableCalendars(account, deps);
  } catch (e) {
    if (e instanceof ReauthRequiredError) return json({ error: "not_connected", message: `${calendarProvider.name} refused the account's access; reconnect it.` }, 409);
    console.error("[connector-pickers] calendar list failed:", e instanceof Error ? e.name : "error");
    return json({ error: "provider_unavailable" }, 502);
  }

  if (save === null) {
    const selected = new Set(selectedCalendars(toSyncAccount(account)));
    return json({
      calendars: listed.map((c) => ({ id: c.id, summary: c.summary, primary: c.primary, access_role: c.accessRole, selected: c.primary || selected.has(c.id) })),
    });
  }

  // A body that names no calendars changes nothing.
  if (body!.calendars === undefined) return json({ ok: true, calendars: Array.isArray(account.config["calendars"]) ? account.config["calendars"] : [] });
  const readable = new Map(listed.map((c) => [c.id, c]));
  const chosen = [...new Set(body!.calendars as string[])];
  if (chosen.some((c) => !readable.has(c))) return json({ error: "unknown_calendar", message: "Pick calendars from the list this account can read." }, 400);
  const secondary = chosen.filter((c) => !readable.get(c)!.primary);
  if (secondary.length > MAX_CALENDARS - 1) return json({ error: "too_many_calendars", message: `At most ${MAX_CALENDARS - 1} calendars besides primary.` }, 400);
  const calendars = await saveList(account, deps, save.by, "calendars", () => secondary);
  return calendars instanceof Response ? calendars : json({ ok: true, calendars });
}

/** The channels a Slack account's bot can list, fetched with the account's own token. */
async function slackChannels(account: ConnectorAccount, deps: PickerDeps): Promise<SlackChannelEntry[] | Response> {
  const runtime = connectorRuntime(deps.storage, {
    kek: deps.kek()!, providers: deps.providers, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.env ? { env: deps.env } : {}),
  });
  const sync = toSyncAccount(account);
  const wiring = runtime.depsFor(sync);
  let res: Awaited<ReturnType<typeof listChannels>>;
  try {
    const client = wiring.client(sync, await wiring.tokenSource(sync, () => {}));
    res = await listChannels(client, account.services.includes(SLACK_PRIVATE_SERVICE));
  } catch (e) {
    if (e instanceof ReauthRequiredError) return json({ error: "not_connected", message: "Slack refused the account's token; reconnect it." }, 409);
    console.error("[connector-pickers] slack channel list failed:", e instanceof Error ? e.name : "error");
    return json({ error: "provider_unavailable" }, 502);
  }
  if (res.ok) return res.body;
  if (res.response.reauth === true) return json({ error: "not_connected", message: "Slack refused the account's token; reconnect it." }, 409);
  if (res.response.class === "forbidden") return json({ error: "missing_scope", message: "The Slack app lacks a scope listing channels needs (channels:read); add it and reinstall the app." }, 409);
  return json({ error: "provider_unavailable" }, 502);
}

/**
 * The conversations a person's own Slack account reads: GET lists every one
 * she is in (Slack's list, with her own token) and whether it is skipped; PUT
 * (or POST) saves `exclude`, ids from that list, into `config.exclude_channels`.
 * Everything not skipped is read.
 */
async function slackConversationPicker(account: ConnectorAccount, deps: PickerDeps, save: PickerSave): Promise<Response> {
  if (account.provider !== "slack" || !isSlackUserAccount(toSyncAccount(account)) || !deps.providers.get("slack")) {
    return json({ error: "no_conversations", message: "Only a person's own Slack account has conversations to pick." }, 400);
  }
  if (account.status !== "active") return json({ error: "not_connected", message: "Reconnect the account before picking its conversations." }, 409);
  const body = save?.body ?? null;
  if (save !== null && (!body || !Array.isArray(body.exclude) || !body.exclude.every(isSlackConversationId))) {
    return json({ error: "invalid_body", message: "Send exclude: a list of conversation ids." }, 400);
  }
  const runtime = connectorRuntime(deps.storage, {
    kek: deps.kek()!, providers: deps.providers, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.env ? { env: deps.env } : {}),
  });
  const sync = toSyncAccount(account);
  const wiring = runtime.depsFor(sync);
  let res: Awaited<ReturnType<typeof userConversations>>;
  try {
    res = await userConversations(wiring.client(sync, await wiring.tokenSource(sync, () => {})));
  } catch (e) {
    if (e instanceof ReauthRequiredError) return json({ error: "not_connected", message: "Slack refused the account's token; reconnect it." }, 409);
    console.error("[connector-pickers] slack conversation list failed:", e instanceof Error ? e.name : "error");
    return json({ error: "provider_unavailable" }, 502);
  }
  if (!res.ok) {
    if (res.response.reauth === true) return json({ error: "not_connected", message: "Slack refused the account's token; reconnect it." }, 409);
    return json({ error: "provider_unavailable" }, 502);
  }
  // The same conversations, in the same order, as the sync's own list (adapter.ts discoverStreams).
  const listed = res.body.filter((c) => !c.isArchived && isSlackConversationId(c.id)).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, MAX_SLACK_CONVERSATIONS);
  if (save !== null) {
    const known = new Set(listed.map((c) => c.id));
    const chosen = [...new Set(body!.exclude as string[])];
    if (chosen.some((c) => !known.has(c))) return json({ error: "unknown_channel", message: "Pick conversations from the list Slack shows for this account." }, 400);
    const exclude = await saveList(account, deps, save.by, "exclude_channels", () => chosen);
    return exclude instanceof Response ? exclude : json({ ok: true, exclude });
  }
  const team = slackTeamOf(sync);
  return json({
    conversations: listed.map((c) => ({
      id: c.id,
      name: c.kind === "im" ? knownSlackName(team, c.user ?? "") ?? `Direct message (${c.user ?? c.id})` : c.name,
      kind: c.kind,
      private: c.isPrivate,
      excluded: !readsConversation(sync, c.id),
    })),
    complete: res.capped !== true && res.body.length <= MAX_SLACK_CONVERSATIONS,
  });
}

/**
 * The Slack channel picker: `save` null lists the channels the bot can see
 * (private ones only for an account granted them), whether the bot was invited
 * to each, and which sync; otherwise saves `channels` (ids Slack lists for the
 * account, the bot a member of each) into the account's config. A person's own
 * Slack account gets the conversation picker instead.
 */
export async function slackChannelPicker(account: ConnectorAccount, deps: PickerDeps, save: PickerSave): Promise<Response> {
  // The owner's own Slack: every conversation he is in, less the ones he skips.
  if (account.provider === "slack" && isSlackUserAccount(toSyncAccount(account))) {
    return slackConversationPicker(account, deps, save);
  }
  if (account.provider !== "slack" || !account.services.includes(SLACK_SERVICE) || !deps.providers.get("slack")) {
    return json({ error: "no_channels", message: "Only a Slack account has channels to pick." }, 400);
  }
  if (account.status !== "active") return json({ error: "not_connected", message: "Reconnect the account before picking its channels." }, 409);

  const body = save?.body ?? null;
  if (save !== null) {
    if (!body) return json({ error: "invalid body" }, 400);
    if (body.channels !== undefined && (!Array.isArray(body.channels) || !body.channels.every((c) => typeof c === "string"))) {
      return json({ error: "channels must be a list of channel ids" }, 400);
    }
  }

  const listed = await slackChannels(account, deps);
  if (listed instanceof Response) return listed;
  const selected = new Set(selectedChannels(toSyncAccount(account)));

  if (save === null) {
    return json({
      channels: listed.map((c) => ({ id: c.id, name: c.name, is_private: c.isPrivate, is_member: c.isMember, selected: selected.has(c.id) })),
      private_channels: account.services.includes(SLACK_PRIVATE_SERVICE),
    });
  }

  // A body that names no channels changes nothing.
  if (body!.channels === undefined) return json({ ok: true, channels: [...selected] });
  const visible = new Map(listed.map((c) => [c.id, c]));
  const chosen = [...new Set(body!.channels as string[])];
  if (chosen.some((c) => !visible.has(c))) return json({ error: "unknown_channel", message: "Pick channels from the list Slack shows for this account." }, 400);
  if (chosen.some((c) => !visible.get(c)!.isMember)) {
    return json({ error: "not_in_channel", message: "Invite the bot to each channel first: type /invite @<your app> in it, then pick it here." }, 400);
  }
  if (chosen.length > MAX_SLACK_CHANNELS) return json({ error: "too_many_channels", message: `At most ${MAX_SLACK_CHANNELS} channels.` }, 400);
  const channels = await saveList(account, deps, save.by, "channels", () => chosen);
  return channels instanceof Response ? channels : json({ ok: true, channels: selectedChannels({ config: { channels } }) });
}

/** The SharePoint sites a Microsoft account can read, fetched with its own credential. */
async function readableSites(account: ConnectorAccount, deps: PickerDeps): Promise<{ sites: SharepointSiteEntry[]; complete: boolean } | Response> {
  const cached = deps.siteCache?.get(account.id);
  if (cached) return cached;
  const runtime = connectorRuntime(deps.storage, {
    kek: deps.kek()!, providers: deps.providers, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.env ? { env: deps.env } : {}),
  });
  const sync = toSyncAccount(account);
  const wiring = runtime.depsFor(sync);
  let res: Awaited<ReturnType<typeof listSharepointSites>>;
  try {
    const client = wiring.client(sync, await wiring.tokenSource(sync, () => {}));
    res = await listSharepointSites(client);
  } catch (e) {
    if (e instanceof ReauthRequiredError) return json({ error: "not_connected", message: "Microsoft refused the account's access; reconnect it." }, 409);
    console.error("[connector-pickers] sharepoint site list failed:", e instanceof Error ? e.name : "error");
    return json({ error: "provider_unavailable" }, 502);
  }
  if (res.ok) {
    const listed = { sites: res.sites, complete: res.complete };
    deps.siteCache?.set(account.id, listed);
    return listed;
  }
  if (res.response.reauth === true) return json({ error: "not_connected", message: "Microsoft refused the account's access; reconnect it." }, 409);
  if (res.response.class === "forbidden") {
    return json({ error: "missing_scope", message: "Microsoft refused to list SharePoint sites for this account (Sites.Read.All); reconnect it with SharePoint ticked." }, 409);
  }
  return json({ error: "provider_unavailable" }, 502);
}

/** A site id or URL as the account's config lists it, compared without case or a trailing slash. */
function siteKey(v: string): string {
  let key = v.trim().toLowerCase();
  while (key.endsWith("/")) key = key.slice(0, -1);
  return key;
}

const MAX_UNTICK = 200;
const MAX_UNTICK_CHARS = 2048;

/** A list of strings the owner unticked: values from an earlier save that the current listing did not include. */
export function untickList(v: unknown): string[] | null {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > MAX_UNTICK || !v.every((x) => typeof x === "string" && x.length <= MAX_UNTICK_CHARS)) return null;
  return v as string[];
}

/** The account's saved `sharepoint_sites` entries (site ids or URLs). */
function savedSites(account: ConnectorAccount): string[] {
  const raw = account.config["sharepoint_sites"];
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
}

/** Saved site entries the listing did not include, once each. */
function unlistedSites(saved: readonly string[], listed: readonly SharepointSiteEntry[]): string[] {
  const known = new Set(listed.flatMap((s) => [siteKey(s.id), ...(s.webUrl !== null ? [siteKey(s.webUrl)] : [])]));
  const out = new Map<string, string>();
  for (const v of saved) if (!known.has(siteKey(v)) && !out.has(siteKey(v))) out.set(siteKey(v), v);
  return [...out.values()];
}

/**
 * The SharePoint site picker: lists the sites Graph's site search finds for
 * the account and which of them it reads (`config.sharepoint_sites`, by site
 * id or URL), plus the saved sites the listing did not include
 * (`listed: false`), and whether the listing is complete; or saves `sites`
 * (Graph site ids from a fresh listing) as that list. A saved site the listing
 * did not include is kept unless it is named in `untick`: a listing capped at
 * 200 sites must not drop a site it never showed. An empty list reads no site.
 */
export async function sharepointSitePicker(account: ConnectorAccount, deps: PickerDeps, save: PickerSave): Promise<Response> {
  if (account.provider !== "microsoft" || !account.services.includes(SHAREPOINT_SERVICE) || !deps.providers.get("microsoft")) {
    return json({ error: "no_sharepoint", message: "Only a Microsoft account connected with SharePoint has sites to pick." }, 400);
  }
  if (account.status !== "active") return json({ error: "not_connected", message: "Reconnect the account before picking its sites." }, 409);

  const body = save?.body ?? null;
  let untick: string[] = [];
  if (save !== null) {
    if (!body) return json({ error: "invalid body" }, 400);
    if (!Array.isArray(body.sites) || !body.sites.every(isSharepointSiteId)) {
      return json({ error: "sites must be a list of SharePoint site ids" }, 400);
    }
    if (new Set(body.sites.map(siteKey)).size > MAX_SITES) return json({ error: "too_many_sites", message: `At most ${MAX_SITES} sites.` }, 400);
    const u = untickList(body.untick);
    if (u === null) return json({ error: "untick must be a list of saved site entries" }, 400);
    untick = u;
  }

  const listed = await readableSites(account, deps);
  if (listed instanceof Response) return listed;

  if (save === null) {
    const saved = savedSites(account);
    const configured = new Set(saved.map(siteKey));
    return json({
      sites: [
        ...listed.sites.map((s) => ({
          id: s.id, name: s.name, web_url: s.webUrl, listed: true,
          selected: configured.has(siteKey(s.id)) || (s.webUrl !== null && configured.has(siteKey(s.webUrl))),
        })),
        ...unlistedSites(saved, listed.sites).map((v) => ({ id: v, name: v, web_url: v.startsWith("https://") ? v : null, listed: false, selected: true })),
      ],
      complete: listed.complete,
    });
  }

  const readable = new Map(listed.sites.map((s) => [siteKey(s.id), s.id]));
  const chosen = [...new Set((body!.sites as string[]).map(siteKey))];
  if (chosen.some((s) => !readable.has(s))) return json({ error: "unknown_site", message: "Pick sites from the list this account can read." }, 400);
  const dropped = new Set(untick.map(siteKey));
  const sites = await saveList(account, deps, save.by, "sharepoint_sites", (before) => {
    const next = [...chosen.map((s) => readable.get(s)!), ...unlistedSites(savedSites(before), listed.sites).filter((v) => !dropped.has(siteKey(v)))];
    if (next.length <= MAX_SITES) return next;
    return json({ error: "too_many_sites", message: `At most ${MAX_SITES} sites, counting the saved sites not in the current list; untick some.` }, 400);
  });
  return sites instanceof Response ? sites : json({ ok: true, sites });
}

/**
 * The repositories a GitHub account syncs: GET lists every repository its own
 * token reads (GitHub's list, read with that token only) and which are
 * picked; PUT (or POST) saves `repos`, names from that list, at most
 * githubMaxRepos of them, into `config.repos`. Nothing else is read.
 */
export async function githubRepoPicker(account: ConnectorAccount, deps: PickerDeps, save: PickerSave): Promise<Response> {
  if (account.provider !== "github" || !deps.providers.getApiKey("github")) {
    return json({ error: "no_repos", message: "Only a GitHub account has repositories to pick." }, 400);
  }
  if (account.status !== "active") return json({ error: "not_connected", message: "Paste a working token before picking repositories." }, 409);
  const body = save?.body ?? null;
  if (save !== null && (!body || !Array.isArray(body.repos) || !body.repos.every((r) => typeof r === "string" && parseRepoRef(r) !== null))) {
    return json({ error: "invalid_body", message: "Send repos: a list of owner/name repositories." }, 400);
  }
  const env = deps.env ?? process.env;
  const max = githubMaxRepos(env);
  const runtime = connectorRuntime(deps.storage, {
    kek: deps.kek()!, providers: deps.providers, ...(deps.fetch ? { fetch: deps.fetch } : {}), env,
  });
  const sync = toSyncAccount(account);
  const wiring = runtime.depsFor(sync);
  const run = async (deadlineMs: number) => listGithubRepos(wiring.client(sync, await wiring.tokenSource(sync, () => {})), { deadlineMs });
  let res: GithubRepoList;
  try {
    res = deps.repoCache ? await deps.repoCache.list(account.id, run) : await run(REPO_LIST_DEADLINE_MS);
  } catch (e) {
    console.error("[connector-pickers] github repository list failed:", e instanceof Error ? e.name : "error");
    return json({ error: "provider_unavailable" }, 502);
  }
  if (!res.ok) {
    if (res.response.reauth === true || res.response.class === "auth_required") {
      return json({ error: "not_connected", message: "GitHub refused the account's token; paste a new one." }, 409);
    }
    return json({ error: "provider_unavailable" }, 502);
  }
  const listed = new Map(res.repos.map((r) => [r.full_name.toLowerCase(), r]));
  if (save !== null) {
    const chosen = [...new Map((body!.repos as string[]).map((r) => [r.toLowerCase(), r])).keys()];
    if (chosen.length > max) return json({ error: "too_many_repos", message: `Pick at most ${max} repositories.` }, 400);
    if (chosen.some((r) => !listed.has(r))) return json({ error: "unknown_repo", message: "Pick repositories from the list GitHub shows for this token." }, 400);
    const names = chosen.map((r) => listed.get(r)!.full_name);
    const repos = await saveList(account, deps, save.by, "repos", () => names);
    return repos instanceof Response ? repos : json({ ok: true, repos });
  }
  const picked = new Set((Array.isArray(account.config["repos"]) ? account.config["repos"] as unknown[] : [])
    .filter((r): r is string => typeof r === "string").map((r) => r.toLowerCase()));
  return json({
    repos: res.repos.map((r) => ({ ...r, selected: picked.has(r.full_name.toLowerCase()) })),
    complete: res.complete,
    ...(res.partial ? { partial: true } : {}),
    max,
  });
}
