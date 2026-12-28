/**
 * Mail tiers: how much of a mail thread a model may read.
 *
 *  - full:    rendered and read as before.
 *  - record:  a bulk thread (render.ts isBulkMessage) the owner never wrote
 *             in. The page is kept and searchable, but its truth says
 *             `ingest_tier: record` and `facts_extraction: false`, so no
 *             model reads it (model-read-opt-out.ts).
 *  - private: a participant (the author or one of the first 100 To/Cc
 *             recipients the adapters keep) is on the owner's
 *             MEMRAIN_CONNECTOR_PRIVATE_SENDERS list. Stored like record.
 *  - none:    only for an account whose config says `mail_tiers: none`. The
 *             owner never wrote in the thread, nobody flagged it (Gmail star
 *             or important, an Outlook flag), every other message is bulk (or
 *             went to more than five people from a sender with no person
 *             page), and no one else in it has a person page. No page is
 *             written: the sync records the thread as seen and skipped. A
 *             thread stored before stays stored, as a record. Private is
 *             decided first.
 *
 * The list holds addresses or `@domain` entries, split by commas, spaces or
 * new lines; `#` starts a comment. An address that does not parse counts by
 * its domain (readAddresses).
 */
import type { Engine } from "../engine/interface.ts";
import { normalizeAlias } from "../page-aliases.ts";
import type { SkippedSyncItem } from "./sync-engine.ts";
import type { ConnectorContext, MailMessage, Person } from "./model.ts";

export const PRIVATE_SENDERS_ENV = "MEMRAIN_CONNECTOR_PRIVATE_SENDERS";

export type MailTier = "full" | "record" | "private" | "none";

/** The account config key that turns the none tier on (`none`); anything else keeps the default (`record`). */
export const MAIL_TIERS_CONFIG = "mail_tiers";
export type MailTiersSetting = "record" | "none";
export const MAIL_TIERS_SETTINGS: readonly MailTiersSetting[] = ["record", "none"];

/** The services whose threads are tiered. */
export const MAIL_SERVICES: readonly string[] = ["gmail", "outlook_mail"];

export function mailTiersSetting(config: Readonly<Record<string, unknown>> | undefined): MailTiersSetting {
  return config?.[MAIL_TIERS_CONFIG] === "none" ? "none" : "record";
}

/** A message to more than this many people, from a sender with no person page, counts as bulk for the none tier. */
const WIDE_RECIPIENTS = 5;

export interface PrivateSenders {
  addresses: ReadonlySet<string>;
  domains: ReadonlySet<string>;
}

/** The list and the entries that are neither an address nor an `@domain`. */
export function parsePrivateSenders(text: string): { list: PrivateSenders; invalid: string[] } {
  const addresses = new Set<string>();
  const domains = new Set<string>();
  const invalid: string[] = [];
  // eslint-disable-next-line regexp/no-super-linear-move -- a setting holds at most 4,096 bytes; 10,000 "#" take 44 ms
  const entries = text.split("\n").flatMap(line => line.replace(/#.*$/, "").split(/[\s,;]+/));
  for (const raw of entries) {
    const entry = raw.trim().toLowerCase();
    if (entry === "") continue;
    if (/^@[^\s@][^\s.@]*\.[^\s@]+$/.test(entry)) domains.add(entry.slice(1));
    else if (/^[^@\s]+@[^@\s]+$/.test(entry)) addresses.add(entry);
    else invalid.push(raw.trim());
  }
  return { list: { addresses, domains }, invalid };
}

let warnedFor: string | null = null;

/** The configured list, or null when it is unset or holds no usable entry. Unreadable entries are skipped with one warning. */
export function privateSendersFromEnv(env: NodeJS.ProcessEnv): PrivateSenders | null {
  const raw = env[PRIVATE_SENDERS_ENV] ?? "";
  const { list, invalid } = parsePrivateSenders(raw);
  if (invalid.length > 0 && warnedFor !== raw) {
    warnedFor = raw;
    // Count only: the entries are the owner's contacts.
    console.warn(`[connectors] ${PRIVATE_SENDERS_ENV}: ${invalid.length} entr${invalid.length === 1 ? "y is" : "ies are"} neither an address nor an @domain and ${invalid.length === 1 ? "is" : "are"} ignored`);
  }
  return list.addresses.size + list.domains.size === 0 ? null : list;
}

/**
 * The addresses in a header value, lowercased, and the domain of every token
 * with an `@` that is not one address (`"a b"@c.example`, `a@b@c.example`),
 * "" when it has none. Linear: single separators, no backtracking.
 */
export function readAddresses(text: string): { addresses: string[]; unread: string[] } {
  const out = { addresses: [] as string[], unread: [] as string[] };
  // Quotes around a local part without spaces say nothing. No apostrophe among the separators: o'brien@… is valid.
  for (const raw of text.toLowerCase().replace(/"([^"\s]*)"@/g, "$1@").split(/[\s<>,;"()]/)) {
    if (!raw.includes("@")) continue;
    const token = raw.replace(/^'/, "").replace(/'$/, "");
    const at = token.lastIndexOf("@");
    const rest = token.slice(at + 1);
    const domain = /^[\p{L}\p{N}\p{M}_-]+(?:\.[\p{L}\p{N}\p{M}_-]+)*/u.exec(rest)?.[0] ?? "";
    if (at > 0 && token.indexOf("@") === at && domain !== "" && domain === rest.replace(/\.$/, "")) out.addresses.push(token.slice(0, at + 1) + domain);
    else out.unread.push(domain);
  }
  return out;
}

/** Whether the list names one of the addresses, or the domain of one that does not parse. */
export function namesPrivate(read: { addresses: readonly string[]; unread: readonly string[] }, list: PrivateSenders): boolean {
  return read.addresses.some(a => list.addresses.has(a) || list.domains.has(a.slice(a.lastIndexOf("@") + 1))) || read.unread.some(d => list.domains.has(d));
}

export function isPrivateParticipant(p: Person, list: PrivateSenders): boolean {
  const written = p.email ?? p.unread ?? "";
  return list.addresses.has(written.trim().toLowerCase()) || namesPrivate(readAddresses(written), list);
}

function address(p: Person | null | undefined): string {
  return (p?.email ?? "").trim().toLowerCase();
}

/**
 * The thread's tier. `mine[i]` says message i is the account's own;
 * `bulkMessage` is the renderer's per-message bulk test.
 */
export function classifyMailTier(
  ctx: ConnectorContext,
  messages: readonly MailMessage[],
  mine: readonly boolean[],
  bulkMessage: (m: MailMessage) => boolean,
): MailTier {
  const participants = messages.flatMap(m => [m.from, ...m.to, ...m.cc]);
  const list = ctx.privateSenders;
  if (list && participants.some(p => isPrivateParticipant(p, list))) return "private";
  const wrote = mine.some(Boolean);
  const known = ctx.knownAddresses;
  if (ctx.mailTiers === "none" && known !== undefined && !wrote) {
    const own = new Set((ctx.ownAddresses ?? [ctx.accountLabel]).map(a => a.trim().toLowerCase()));
    const anyKnown = participants.some(p => { const a = address(p); return a !== "" && !own.has(a) && known.has(a); });
    const flagged = messages.some(m => m.flagged === true);
    const others = messages.filter((_, i) => mine[i] !== true);
    const bulkish = (m: MailMessage) => bulkMessage(m) || (m.to.length + m.cc.length > WIDE_RECIPIENTS && !known.has(address(m.from)));
    if (!anyKnown && !flagged && others.length > 0 && others.every(bulkish)) return "none";
  }
  return !wrote && messages.some(bulkMessage) ? "record" : "full";
}

/** The thread's addresses that a live person page in any source declares as an alias (lowercased). */
export async function knownPersonAddresses(engine: Engine, messages: readonly MailMessage[]): Promise<Set<string>> {
  const byNorm = new Map<string, string>();
  for (const p of messages.flatMap(m => [m.from, ...m.to, ...m.cc])) {
    const a = address(p);
    const norm = normalizeAlias(a);
    if (a !== "" && norm.includes("@")) byNorm.set(norm, a);
  }
  if (byNorm.size === 0) return new Set();
  const r = await engine.query<{ alias_norm: string }>(
    // scope: operator-only a yes/no per address (is there a person page for it), read by the sync deciding the none tier
    `SELECT DISTINCT pa.alias_norm FROM page_aliases pa
       JOIN pages p ON p.slug = pa.slug AND p.deleted_at IS NULL
      WHERE pa.alias_norm = ANY($1::text[]) AND p.type = 'person'`,
    [[...byNorm.keys()]],
  );
  return new Set(r.rows.map(row => byNorm.get(row.alias_norm) ?? row.alias_norm));
}

/** Whether this account already stored a page for the thread. */
export async function hasStoredPage(engine: Engine, accountId: string, externalId: string): Promise<boolean> {
  const r = await engine.query<{ hit: number }>(
    `SELECT 1 AS hit FROM connector_items WHERE account_id = $1 AND external_id = $2 AND page_slug IS NOT NULL LIMIT 1`,
    [accountId, externalId],
  );
  return r.rows.length > 0;
}

/**
 * Settles a page the renderer tiered `none`. Returns the item the sync records
 * as seen and skipped (no page), or null when the page is to be stored, after
 * turning its truth to `record` in place: a thread that already has a page
 * keeps it up to date as a record (a skip would hold it, and its page would go
 * stale), and a skip needs a version to settle on. Any other tier: null,
 * page untouched.
 */
export function applyNoneTier(page: { externalId: string; truth: Record<string, unknown> }, version: string | null, stored: boolean): SkippedSyncItem | null {
  if (page.truth["ingest_tier"] !== "none") return null;
  if (version === null || stored) {
    page.truth["ingest_tier"] = "record";
    return null;
  }
  return { externalId: page.externalId, version, skipped: { code: "mail_tier_none", message: "bulk mail from no one known, never answered: not stored (mail tiers: none)" } };
}
