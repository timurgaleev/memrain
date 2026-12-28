/**
 * The link from a stored page back to the item it was read from: the mail in
 * Gmail, the event in the calendar, the file in Drive, the pull request.
 *
 * It is looked up when a page is shown and put on the response alone. It never
 * enters a page, a chunk, an embedding, a prompt or a stored chat turn, so the
 * one question of who may have it is asked at one place, linkAllowed, for every
 * surface (the page view, search, Ask, the digest item page, MCP).
 *
 * Where it comes from, the stored one first:
 *   - connector_items.source_url (migration 260), given by the provider;
 *   - otherwise built from the item's own id, where the provider's web app has
 *     an address for it: a Gmail thread, a calendar event, a Slack channel, a
 *     Teams chat;
 *   - for files and GitHub, the link their page already carries.
 * Contacts and Teams transcripts have none; their service's declaration says
 * why (ProviderService.noLink).
 *
 * Whatever its origin, a link leaves only as https, on the service's own hosts,
 * without a user name or port, and at most MAX_LINK_CHARS long.
 */
import type { Engine } from "../engine/interface.ts";
import { readBrainAccess } from "../caller-access.ts";
import { andFolderPage } from "../folder-access.ts";
import { calendarKey as googleCalendarKey, calendarOfItem, selectedCalendars } from "./google/calendar.ts";
import { CONSUMER_TENANT_ID, MAX_LINK_CHARS, PROVIDER_TENANT_ID, SERVICE_PROVIDER, type ConnectorService } from "./model.ts";
import { driveLink } from "./render.ts";
import { slackTeamOf } from "./slack/adapter.ts";

/** What a link can lead to: a connector's service, or GitHub, whose pages come from a sync of their own. */
export type LinkService = ConnectorService | "github";

/** Files and GitHub items have their own access rules at the provider, so their link is no more than the page itself. */
const SHARED_SERVICES: ReadonlySet<LinkService> = new Set<LinkService>(["google_drive", "onedrive", "sharepoint", "github"]);

const OUTLOOK_HOSTS = ["outlook.office365.com", "outlook.office.com", "outlook.live.com", "outlook.cloud.microsoft"];
const microsoftFile = (u: URL): boolean => u.hostname === "onedrive.live.com" || u.hostname === "1drv.ms" || u.hostname.endsWith(".sharepoint.com");
/** The hosts each service's web app is on; a link anywhere else is dropped. */
const HOSTS: Partial<Record<LinkService, (url: URL) => boolean>> = {
  google_drive: (u) => u.hostname === "docs.google.com" || u.hostname === "drive.google.com",
  onedrive: microsoftFile,
  sharepoint: microsoftFile,
  gmail: (u) => u.hostname === "mail.google.com",
  google_calendar: (u) => u.hostname === "calendar.google.com" || (u.hostname === "www.google.com" && u.pathname.startsWith("/calendar/")),
  outlook_mail: (u) => OUTLOOK_HOSTS.includes(u.hostname),
  outlook_calendar: (u) => OUTLOOK_HOSTS.includes(u.hostname),
  slack: (u) => u.hostname === "slack.com" || u.hostname.endsWith(".slack.com"),
  teams_chat: (u) => u.hostname === "teams.microsoft.com",
  fireflies: (u) => u.hostname === "app.fireflies.ai",
  github: (u) => u.hostname === "github.com",
};

/** `raw` when it may be shown as a link of `service`, else null. The only way a link gets stored or out. */
export function checkedLink(service: LinkService, raw: unknown): string | null {
  if (typeof raw !== "string" || raw === "" || raw.length > MAX_LINK_CHARS) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || HOSTS[service]?.(url) !== true) return null;
  const link = url.toString();
  return link.length > MAX_LINK_CHARS ? null : link;
}

/** An item as its account stored it. */
export interface LinkItem {
  externalId: string;
  /** connector_items.source_url: null before it was looked up, empty when there is none. */
  sourceUrl: string | null;
  accountLabel: string;
  config: Readonly<Record<string, unknown>>;
}

const enc = encodeURIComponent;
/** An item id that ends in the day it covers (a Slack channel's or a Teams chat's day). */
const DAY_ITEM_RE = /^(.+):\d{4}-\d{2}-\d{2}$/;

/** The address of an item in its provider's web app, from its id alone; null where there is no such form. */
function builtLink(service: LinkService, item: LinkItem): string | null {
  const id = item.externalId;
  switch (service) {
    case "gmail":
      // Undocumented and may change: Gmail's own address of a thread. `authuser` picks the account when several are signed in.
      return /^[0-9a-f]{1,32}$/i.test(id) ? `https://mail.google.com/mail/?authuser=${enc(item.accountLabel)}#all/${id}` : null;
    case "google_calendar": {
      const at = calendarOfItem(id, selectedCalendars({ config: item.config }), googleCalendarKey);
      if (at === null || at.eventId === null) return null;
      // Undocumented and may change: `eid` as Google's own htmlLink carries it. The primary calendar's id is the account's address.
      const calendar = at.calendarId === "primary" ? item.accountLabel : at.calendarId;
      return `https://calendar.google.com/calendar/event?eid=${Buffer.from(`${at.eventId} ${calendar}`).toString("base64url")}`;
    }
    case "outlook_calendar": {
      const cut = id.indexOf(":");
      if (cut <= 0 || id.startsWith("calendar:")) return null;
      // learn.microsoft.com/graph/api/resources/event (webLink): the form the current Outlook opens.
      const host = item.config[PROVIDER_TENANT_ID] === CONSUMER_TENANT_ID ? "outlook.live.com" : "outlook.office365.com";
      return `https://${host}/calendar/item/${enc(id.slice(cut + 1))}`;
    }
    case "slack": {
      const channel = DAY_ITEM_RE.exec(id)?.[1];
      const team = slackTeamOf(item);
      // docs.slack.dev, deep linking: opens the channel, whatever the workspace's address is.
      return channel === undefined || team === null || !/^[A-Z0-9]{2,32}$/.test(channel) ? null : `https://slack.com/app_redirect?team=${team}&channel=${channel}`;
    }
    case "teams_chat": {
      const chat = DAY_ITEM_RE.exec(id)?.[1];
      // learn.microsoft.com/microsoftteams/platform, deep link to a chat.
      return chat === undefined ? null : `https://teams.microsoft.com/l/chat/${enc(chat)}/conversations`;
    }
    default:
      return null;
  }
}

/** The link to a stored item: the one its provider gave, else one built from its id; null when there is none. */
export function sourceLink(service: LinkService, item: LinkItem): string | null {
  return checkedLink(service, item.sourceUrl) ?? checkedLink(service, builtLink(service, item));
}

/**
 * Who a link is for: the person behind a session or a personal token. An owner
 * is one whether or not the brain names their member. Null for everybody else:
 * the public, and a token that is not the owner's own.
 */
export interface LinkReader {
  memberId: string | null;
  owner: boolean;
}

/**
 * Whether `reader` may be given the link of an item of `service` that
 * `account` holds, on top of being able to read the page. Mail, chats,
 * calendars and meetings open in one person's own account, so only that person
 * gets their link. An account without a member is the owner's; in a database
 * moved over from Memrain Pro another member's account is not.
 */
export function linkAllowed(reader: LinkReader | null, account: { memberId: string | null } | null, service: LinkService): boolean {
  if (reader === null) return false;
  if (SHARED_SERVICES.has(service)) return true;
  if (account === null) return false;
  return account.memberId === null ? reader.owner : account.memberId === reader.memberId;
}

/** The reader behind a session: `memberId` null is the brain's owner in the admin. */
export async function linkReaderOf(engine: Pick<Engine, "query">, memberId: string | null): Promise<LinkReader> {
  const { ownerMember } = await readBrainAccess(engine);
  return memberId === null ? { memberId: ownerMember, owner: true } : { memberId, owner: memberId === ownerMember };
}

interface Row {
  slug: string;
  source_id: string;
  connector: string | null;
  code_host: string | null;
  file_link: string | null;
  url: string | null;
  external_id: string | null;
  source_url: string | null;
  provider: string | null;
  account_label: string | null;
  member_id: string | null;
  config: Record<string, unknown> | string | null;
}

/** A page's link, and the source the page is in. */
export interface PageLink {
  url: string;
  sourceId: string;
}

/**
 * The link of each of these pages that has one `reader` may be given, by
 * slug, in one query however many there are. The caller has already decided
 * that the pages may be read; a folder rule in force is asked again. A slug
 * taken from a search hit or a citation is only a name, which any document may
 * carry: its caller also checks that `sourceId` is where the hit was read.
 */
export async function sourceLinks(engine: Pick<Engine, "query">, reader: LinkReader | null, slugs: readonly string[]): Promise<Map<string, PageLink>> {
  const out = new Map<string, PageLink>();
  if (reader === null || slugs.length === 0) return out;
  const r = await engine.query<Row>(
    // A part of a long page (`<slug>/part-001`) belongs to the item of its first page, and an item only to a page of its
    // account's own source: a page's text may claim either. The copy that wrote the page goes first, a deleted item last.
    // scope: operator-only links of pages the caller's own read already returned
    `SELECT p.slug, COALESCE(p.source_id, 'default') AS source_id, p.compiled_truth->>'connector' AS connector, p.compiled_truth->>'provider' AS code_host,
            p.compiled_truth->>'web_view_link' AS file_link, p.compiled_truth->>'url' AS url,
            ci.external_id, ci.source_url, ca.provider, ca.account_label, ca.member_id, ca.config
       FROM pages p
       LEFT JOIN (connector_items ci JOIN connector_accounts ca ON ca.id = ci.account_id)
         ON ci.page_slug = CASE WHEN starts_with(p.slug, (p.compiled_truth->>'part_of') || '/part-') THEN p.compiled_truth->>'part_of' ELSE p.slug END
        AND ca.source_id = p.source_id
      WHERE p.slug = ANY($1::text[]) AND p.deleted_at IS NULL${andFolderPage("p.slug")}
      ORDER BY p.slug, (ci.deleted_upstream_at IS NOT NULL), (ci.content_hash IS NULL), ci.external_id`,
    [[...new Set(slugs)]],
  );
  for (const row of r.rows) {
    if (out.has(row.slug)) continue;
    const link = linkOf(row, reader);
    if (link !== null) out.set(row.slug, { url: link, sourceId: row.source_id });
  }
  return out;
}

function linkOf(row: Row, reader: LinkReader): string | null {
  if (row.code_host === "github" && row.connector === null) return linkAllowed(reader, null, "github") ? checkedLink("github", row.url) : null;
  if (row.connector === null || !Object.hasOwn(SERVICE_PROVIDER, row.connector)) return null;
  const service = row.connector as ConnectorService;
  if (SHARED_SERVICES.has(service)) {
    // Links were cut at 500 characters before they were dropped when too long: one of that length opens nothing.
    return row.file_link?.length !== 500 && linkAllowed(reader, null, service) ? checkedLink(service, row.file_link) : null;
  }
  // The item row decides whose it is, never the page's own text: the service must be one its account's provider has.
  if (row.external_id === null || row.provider !== SERVICE_PROVIDER[service] || !linkAllowed(reader, { memberId: row.member_id }, service)) return null;
  return sourceLink(service, {
    externalId: row.external_id, sourceUrl: row.source_url, accountLabel: row.account_label ?? "",
    config: (typeof row.config === "string" ? JSON.parse(row.config) as Record<string, unknown> : row.config) ?? {},
  });
}
