/**
 * Mail tiers: how much of a mail thread a model may read.
 *
 *  - full:    rendered and read as before.
 *  - record:  a bulk thread (render.ts isBulk) the owner never wrote in. The
 *             page is kept and searchable, but its truth says
 *             `facts_extraction: false`, so paid fact extraction skips it.
 *  - private: a participant (the author or one of the first 100 To/Cc
 *             recipients the adapters keep) is on the owner's
 *             MEMRAIN_CONNECTOR_PRIVATE_SENDERS list. Stored like record, and
 *             the reply judge skips it too. Not covered yet: the opt-in
 *             synthesis phases that read every stored document.
 *
 * The list holds addresses or `@domain` entries, split by commas, spaces or
 * new lines; `#` starts a comment.
 */
import type { Person } from "./model.ts";

export const PRIVATE_SENDERS_ENV = "MEMRAIN_CONNECTOR_PRIVATE_SENDERS";

export type MailTier = "full" | "record" | "private";

export interface PrivateSenders {
  addresses: ReadonlySet<string>;
  domains: ReadonlySet<string>;
}

/** The list and the entries that are neither an address nor an `@domain`. */
export function parsePrivateSenders(text: string): { list: PrivateSenders; invalid: string[] } {
  const addresses = new Set<string>();
  const domains = new Set<string>();
  const invalid: string[] = [];
  const entries = text.split("\n").flatMap(line => line.replace(/#.*$/, "").split(/[\s,;]+/));
  for (const raw of entries) {
    const entry = raw.trim().toLowerCase();
    if (entry === "") continue;
    if (/^@[^@\s]+\.[^@\s]+$/.test(entry)) domains.add(entry.slice(1));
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

export function isPrivateParticipant(p: Person, list: PrivateSenders): boolean {
  const address = (p.email ?? "").trim().toLowerCase();
  const at = address.lastIndexOf("@");
  return at > 0 && (list.addresses.has(address) || list.domains.has(address.slice(at + 1)));
}
