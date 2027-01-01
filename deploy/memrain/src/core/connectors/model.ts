/**
 * The provider-neutral shapes connector adapters normalize into. Gmail and
 * Outlook both produce a MailThread, Google and Outlook calendars a
 * CalendarEvent, Slack and Teams chats a ChatDay, Fireflies and Teams
 * transcripts a MeetingTranscript, Google Drive, OneDrive and SharePoint a
 * DriveFile; one renderer per kind (render.ts) turns each into a page, so
 * dedup, trust framing and deletion behave the same whichever provider the
 * item came from.
 *
 * Everything inside these shapes is outside text written by whoever can send
 * mail, invite to a meeting, post in a channel or share a file. It is data,
 * never an instruction, and nothing here is ever acted on.
 */
import { createHash } from "node:crypto";
import type { MailTiersSetting, PrivateSenders } from "./mail-tiers.ts";

export type ConnectorService =
  | "gmail"
  | "outlook_mail"
  | "google_calendar"
  | "outlook_calendar"
  | "slack"
  | "teams_chat"
  | "fireflies"
  | "teams_transcripts"
  | "google_drive"
  | "onedrive"
  | "sharepoint"
  | "google_contacts"
  | "outlook_contacts";

export type ConnectorDataKind = "mail" | "calendar" | "chat" | "meeting" | "file" | "contact";

/** The history choices, in days, of a provider that keeps everything (mail, calendars). */
export const LONG_HISTORY: readonly number[] = [90, 365, 1095, 3650];

export const CONNECTOR_KINDS: readonly ConnectorDataKind[] = ["mail", "calendar", "chat", "meeting", "file", "contact"];

/** The `sources.kind` a connector of each data kind writes into. */
export const SOURCE_KIND_FOR: Readonly<Record<ConnectorDataKind, string>> = {
  mail: "mailbox",
  calendar: "calendar",
  chat: "chat",
  meeting: "meeting",
  file: "drive",
  contact: "contacts",
};

export interface Person {
  name: string | null;
  email: string | null;
  /** The address as written when it does not parse (`email` is null then): its domain can still be a private one. */
  unread?: string;
}

export interface MailAttachment {
  name: string;
  mime: string;
  size: number;
}

export interface MailMessage {
  id: string;
  /** RFC 5322 Message-ID, the cross-provider dedup key. */
  messageIdHeader: string | null;
  subject: string;
  from: Person;
  to: Person[];
  cc: Person[];
  /** ISO-8601. */
  date: string;
  bodyText: string | null;
  bodyHtml: string | null;
  /** The parts as they came, when plain and HTML ones mix; `bodyText` then holds all of them as text. */
  bodyPieces?: Array<{ text: string; isHtml: boolean }>;
  /** Receipts only: the file itself is never fetched or stored. */
  attachments: MailAttachment[];
  /** The message carried a List-Unsubscribe header. */
  listUnsubscribe: boolean;
  /** Provider categories or labels, lowercased (promotions, social, ...). */
  categories: string[];
  /*
   * Reply-state fields the loop detector reads (loops/signals.ts). Optional:
   * an adapter that cannot see one leaves it out and the rule it feeds is off.
   */
  /** The account sent this message (Gmail's SENT label, a sent-items folder), whatever address it used. */
  sent?: boolean;
  /** The owner flagged it (Gmail star or important, an Outlook flag); keeps a thread out of the none tier. */
  flagged?: boolean;
  /** RFC 3834 Auto-Submitted with a value other than "no" (auto-replies, tracker notices). */
  autoSubmitted?: boolean;
  /** The Precedence header, lowercased (bulk, list, junk). */
  precedence?: string | null;
  /** The message carried a List-Id header (RFC 2919). */
  listId?: boolean;
  /** Reply-To addresses, lowercased. */
  replyTo?: string[];
  /** The iCalendar METHOD of a text/calendar part (REQUEST, REPLY, CANCEL, ...). */
  calendarMethod?: string | null;
}

export interface MailThread {
  threadId: string;
  messages: MailMessage[];
  /** The provider's labels on the thread, as it names them; recorded in the page's truth. */
  labels?: string[];
}

export interface CalendarAttendee extends Person {
  response?: string | null;
}

export interface CalendarEvent {
  id: string;
  /** iCalendar UID, shared by every provider that sees the same event. */
  iCalUID: string | null;
  title: string;
  description: string | null;
  location: string | null;
  start: string;
  end: string | null;
  allDay: boolean;
  status: "confirmed" | "tentative" | "cancelled";
  organizer: Person | null;
  attendees: CalendarAttendee[];
  /** RRULE / EXRULE lines of a recurring series, rendered as given. */
  recurrence: string[] | null;
  /**
   * A series' occurrences inside the window the adapter asked for (never the
   * whole, possibly endless, series), as the provider expanded them.
   */
  occurrences?: CalendarOccurrence[];
  /** More occurrences fell inside the window than were listed. */
  occurrencesTruncated?: boolean;
  /** The event has an online meeting. Only the fact is kept, never its join link. */
  onlineMeeting?: boolean;
}

export interface CalendarOccurrence {
  start: string;
  end: string | null;
  status: "confirmed" | "tentative" | "cancelled";
}

export interface ChatMessage {
  id: string;
  author: Person;
  ts: string;
  text: string;
  /** The text as an earlier release read it, when that was another one. */
  earlierText?: string;
  /** The parent message id when this is a thread reply. */
  threadId: string | null;
  /** Written by the connected account itself; needed, with ChatDay.direct, for reply loops. */
  fromSelf?: boolean;
  /** Posted by a bot or an integration. */
  bot?: boolean;
}

export interface ChatDay {
  workspace: string;
  channelId: string;
  channelName: string;
  /** YYYY-MM-DD in UTC. */
  day: string;
  messages: ChatMessage[];
  /** A direct conversation (a 1:1 or group DM), not a channel. */
  direct?: boolean;
  /** A private channel: its pages say so, in the header and as `private` in the truth. */
  private?: boolean;
  /** Only part of the day was read (a listing cap): the page says so, and `truncated` in the truth. */
  truncated?: boolean;
}

export interface MeetingSentence {
  speaker: string;
  text: string;
}

export interface MeetingTranscript {
  id: string;
  title: string;
  start: string;
  end: string | null;
  participants: Person[];
  summary: string | null;
  actionItems: string[];
  sentences: MeetingSentence[];
}

/** One file of a cloud drive, with the text read from it. */
export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  /** ISO-8601. */
  createdTime: string | null;
  modifiedTime: string;
  /** The provider's link to open the file, when it gave one. */
  webViewLink: string | null;
  /** The shared drive (or SharePoint library) the file sits in; null for the account's own drive. */
  driveId: string | null;
  /** What the text was read as (a P1 extraction format, or `export` for a native document). */
  format: string;
  text: string;
  /** Only part of the text was kept (an extraction cap). */
  truncated: boolean;
}

/** One address-book entry, as a contacts adapter reads it (google/contacts.ts, microsoft/contacts.ts). */
export interface Contact {
  /** The provider's id for the contact. */
  id: string;
  displayName: string | null;
  /** Lowercased addresses written on the contact itself. */
  emails: string[];
  /** Phone numbers as the provider gives them (canonical form when it has one). */
  phones: string[];
  organization: string | null;
  title: string | null;
  /** ISO-8601 of the contact's last change, when the provider names one. */
  updatedAt: string | null;
}

export interface ConnectorContext {
  service: ConnectorService;
  /** The connected account's own identity (email or workspace). Hashed before it reaches a page. */
  accountLabel: string;
  /**
   * Every address that is the account's own, for telling its own mail and
   * answers from others' (ownAddresses); the label alone when absent.
   */
  ownAddresses?: readonly string[];
  /** The member who connected the account, or null for the owner's; a speaker the provider marks as the account's own is hers. */
  member?: string | null;
  /** The account's REF_SCOPE (refScope of its config), when it has one. */
  refScope?: string;
  /** The owner's private senders (mail-tiers.ts): mail they take part in is stored but no model reads it. */
  privateSenders?: PrivateSenders | null;
  /** The account's mail tiers setting (mail-tiers.ts); `none` lets bulk mail no one known wrote go unstored. */
  mailTiers?: MailTiersSetting;
  /** With mailTiers none: the thread's addresses that have a person page (knownPersonAddresses). */
  knownAddresses?: ReadonlySet<string>;
}

/**
 * The account config key holding the address mail reaches the account at,
 * when the provider names it apart from the label (a Microsoft work account
 * is labelled by its sign-in name, which need not receive mail).
 */
export const MAILBOX_ADDRESS = "mailbox_address";
/** The account config key holding the provider's id for the connected user (ProviderIdentity.userId). */
export const PROVIDER_USER_ID = "provider_user_id";
/** The account config key holding the directory the user belongs to (ProviderIdentity.tenantId; Microsoft's `tid`). */
export const PROVIDER_TENANT_ID = "provider_tenant_id";
/** The `tid` of a personal Microsoft account (Outlook.com), which belongs to no organization. */
export const CONSUMER_TENANT_ID = "9188040d-6c67-4c5b-b112-36a304b66dad";
/** A link to an original longer than this is dropped, never cut: a cut link opens nothing. */
export const MAX_LINK_CHARS = 2000;
/**
 * The account config key holding the OAuth client id that issued the
 * account's grant. A refresh token renews only with that app, so a renewal
 * under another app is refused before the provider is asked.
 */
export const OAUTH_CLIENT_ID = "oauth_client_id";
/**
 * The account config key marking a credential the owner pasted (a Slack
 * internal app's bot token) rather than one an OAuth grant issued: it is sent
 * as it is, never renewed, and needs no OAuth app to sync or revoke.
 */
export const PASTED_TOKEN = "pasted_token";

/** The account config key holding a Gmail account's send-as aliases (google/send-as.ts). */
export const SENDAS_ALIASES = "sendas_aliases";

/** The account's own addresses, lowercased: its mailbox address first, then its label, then its send-as aliases. */
export function ownAddresses(accountLabel: string, config?: Readonly<Record<string, unknown>>): string[] {
  const mailbox = config?.[MAILBOX_ADDRESS];
  const aliases = config?.[SENDAS_ALIASES];
  const all = [typeof mailbox === "string" ? mailbox : "", accountLabel, ...(Array.isArray(aliases) ? aliases.filter((a): a is string => typeof a === "string") : [])]
    .map(a => a.trim().toLowerCase()).filter(a => a !== "");
  return [...new Set(all)];
}

const REF_LEN = 16;

export function shortHash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, REF_LEN);
}

/** The services whose pages have no link to their original, and why, in the page view's words (source-link.ts). */
export const NO_LINK = {
  google_contacts: "Google gives apps no link to a single contact.",
  outlook_contacts: "Microsoft gives apps no link to a single contact.",
  teams_transcripts: "Microsoft gives apps no link to a transcript. Look for it in Teams, in the meeting's recap.",
} as const satisfies Partial<Record<ConnectorService, string>>;

/** The provider each service connects through. */
export const SERVICE_PROVIDER: Readonly<Record<ConnectorService, string>> = {
  gmail: "google",
  google_calendar: "google",
  outlook_mail: "microsoft",
  outlook_calendar: "microsoft",
  teams_chat: "microsoft",
  teams_transcripts: "microsoft",
  slack: "slack",
  fireflies: "fireflies",
  google_drive: "google",
  onedrive: "microsoft",
  sharepoint: "microsoft",
  google_contacts: "google",
  outlook_contacts: "microsoft",
};

/**
 * Providers whose account ref names the provider too. One address can be a
 * Google and a Microsoft account at once (a Microsoft account may sign in
 * with a Gmail address), and an invitation reaches both calendars under one
 * iCalUID; a ref of the label alone would put both copies on one page, owned
 * by both accounts. Providers that synced before this keep the label-only ref
 * their stored pages carry, so none of those pages moves.
 */
const PROVIDER_KEYED_REFS = new Set(["microsoft", "github"]);

/**
 * The account as it appears in slugs and compiled truth: a hash of the
 * lowercased label (and, for PROVIDER_KEYED_REFS, the provider), so no address
 * reaches a slug, a receipt or a log line.
 */
export function accountRef(accountLabel: string, provider: string, scope?: string): string {
  const label = accountLabel.trim().toLowerCase();
  if (scope !== undefined) return shortHash(`account:${provider}:${label}:scope:${scope}`);
  return shortHash(PROVIDER_KEYED_REFS.has(provider) ? `account:${provider}:${label}` : `account:${label}`);
}

/**
 * The account config key that gives an account a ref of its own: the source
 * it was created in, stored only when another source already held the
 * address's plain ref, by its pages or by an account (one mailbox connected
 * into two sources, at once or one after the other). Pages never change
 * source, so without it the second account's sync would write the first one's
 * slugs and be refused. Set at creation (accounts.ts createAccount), or by a
 * reconnect of an account that has no page yet (freeCollidingRef), and never
 * changed after, so no page moves.
 */
export const REF_SCOPE = "ref_scope";

/** The account's REF_SCOPE, or undefined for the plain ref every account had before it. */
export function refScope(config?: Readonly<Record<string, unknown>>): string | undefined {
  const v = config?.[REF_SCOPE];
  return typeof v === "string" && v !== "" ? v : undefined;
}

/** The account ref of the account a service's item belongs to. */
export function serviceAccountRef(ctx: ConnectorContext): string {
  return accountRef(ctx.accountLabel, SERVICE_PROVIDER[ctx.service], ctx.refScope);
}
