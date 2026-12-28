/**
 * The Outlook contacts adapter: the account's default contacts folder
 * (Graph `GET /me/contacts`, learn.microsoft.com/graph/api/user-list-contacts)
 * as one stream, one person page per contact (render.ts renderContact), in
 * the account's owner-only contacts source. Same rule as Google Contacts:
 * nothing syncs before the owner confirmed the dry run (`contacts_confirmed`).
 *
 * An address book is small, so the adapter lists it whole, at most every six
 * hours, paged by `@odata.nextLink`, instead of keeping a delta link whose
 * folder-scoped form Graph documents per folder id. Each listing that gets
 * through reports every stored contact it did not see as missing, and only a
 * 404 on that contact's own id, while the address book itself can be read,
 * deletes its page (proveGone): the mailbox is the account's own, so nobody
 * can have taken access to one contact away. A contact moved to another
 * contacts folder gets a new id there, and that folder is not read: its page
 * goes too. A next link Graph no longer takes (404 or 410) starts the listing
 * over.
 *
 * A listing can take several runs. Each later one first asks for the contacts
 * modified since the last listing or the last such read (`live`, livePage),
 * so a new contact does not wait for the listing to end. Graph documents no
 * such filter for contacts by name; where it refuses one, the listing alone
 * brings them.
 */
import type { ConnectorClient, ConnectorResponse } from "../client.ts";
import { renderContact } from "../render.ts";
import { syncItemFromPage } from "../sync-item.ts";
import { refScope, type Contact, type ConnectorContext } from "../model.ts";
import type { ItemBudget, PageResult, RefetchContext, RefetchResult, SyncAccount, SyncAdapter, SyncItem } from "../sync-engine.ts";
import { containerOpen, proofRefusal, type ContainerVerdict, type ProofContext, type ProofVerdict } from "../settle-held.ts";
import type { AdapterContext } from "../providers.ts";
import { CONTACTS_CONFIRMED, CONTACTS_STREAM } from "../google/contacts.ts";
import { graphGet, graphLinkPath, preferHeader } from "./graph-client.ts";

export const OUTLOOK_CONTACTS_SERVICE = "outlook_contacts";
export const MICROSOFT_CONTACTS_READ = "Contacts.Read";
export const OUTLOOK_CONTACT_PREFIX = "mscontact:";

const PAGE_SIZE = 100;
const LIST_EVERY_MS = 6 * 3_600_000;
const RECONCILE_CLOCK_MARGIN_MS = 5 * 60_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_CURSOR_FIELD = 8192;
const ID_RE = /^[\w+/=-]{1,400}$/;
const SELECT = "displayName,emailAddresses,businessPhones,homePhones,mobilePhone,companyName,jobTitle,lastModifiedDateTime,changeKey";

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/**
 * `link` mid-listing; `since` when the listing began; `incomplete` once it met
 * a contact it could not name (it then deletes nothing); `listedAt` when the
 * last listing finished. `live`, mid-listing: what changed before it was read already.
 */
export interface OutlookContactsCursor {
  v: 1;
  link: string | null;
  since: string | null;
  incomplete: boolean;
  listedAt: string | null;
  live?: string;
}

export function parseOutlookContactsCursor(cursor: string | null): OutlookContactsCursor | null {
  if (cursor === null || cursor === "") return null;
  let raw: unknown;
  try {
    raw = JSON.parse(cursor);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.v !== 1) return null;
  const date = (v: unknown) => v === null || (typeof v === "string" && Number.isFinite(Date.parse(v)));
  if (!(raw.link === null || (typeof raw.link === "string" && raw.link.length <= MAX_CURSOR_FIELD && graphLinkPath(`https://graph.microsoft.com${raw.link}`) === raw.link))) return null;
  if (!date(raw.since) || !date(raw.listedAt) || typeof raw.incomplete !== "boolean") return null;
  if (raw.link !== null && raw.since === null) return null;
  return { v: 1, link: raw.link as string | null, since: raw.since as string | null, incomplete: raw.incomplete, listedAt: raw.listedAt as string | null, ...(typeof raw.live === "string" && date(raw.live) ? { live: raw.live } : {}) };
}

export function contactFromGraph(c: Json): Contact | null {
  const id = str(c.id);
  if (id === null || !ID_RE.test(id)) return null;
  const emails = (Array.isArray(c.emailAddresses) ? c.emailAddresses : []).filter(isRecord)
    .map((e) => (str(e.address) ?? "").trim().toLowerCase()).filter((v) => v.includes("@"));
  const phones = [
    ...(Array.isArray(c.businessPhones) ? c.businessPhones : []),
    ...(Array.isArray(c.homePhones) ? c.homePhones : []),
    c.mobilePhone,
  ].map((p) => (str(p) ?? "").trim()).filter((p) => p !== "");
  return {
    id,
    displayName: str(c.displayName),
    emails: [...new Set(emails)],
    phones: [...new Set(phones)],
    organization: str(c.companyName),
    title: str(c.jobTitle),
    updatedAt: str(c.lastModifiedDateTime),
  };
}

function invalid(res: ConnectorResponse, what: string): PageResult {
  return { ok: false, response: { ...res, class: "challenge", body: null, error: `unexpected ${what} response` } };
}

class OutlookContactsAdapter implements SyncAdapter {
  private readonly ctx: ConnectorContext;
  /** Whether this run has read what changed. */
  private changesRead = false;
  /** Where that read stands; only its end is stored, so a run cut short starts it over. */
  private livePass: { asked: string; link: string } | null = null;

  constructor(private readonly account: SyncAccount, private readonly now: () => number) {
    this.ctx = { service: "outlook_contacts", accountLabel: account.accountLabel ?? "", refScope: refScope(account.config) };
  }

  streams(): string[] {
    return this.account.config?.[CONTACTS_CONFIRMED] === true ? [CONTACTS_STREAM] : [];
  }

  firstListing(cursor: string): boolean {
    const st = parseOutlookContactsCursor(cursor);
    return st !== null && st.listedAt === null;
  }

  /** Before a run lists on, it reads what changed. */
  loadsOld(_stream: string, cursor: string | null): boolean | undefined {
    return (parseOutlookContactsCursor(cursor)?.link ?? null) === null ? undefined : this.changesRead;
  }

  /** `at` (ms), or a moment before it for a clock that may have stepped back. */
  private justBefore(at: number): string {
    return new Date(at - RECONCILE_CLOCK_MARGIN_MS).toISOString();
  }

  private start(listedAt: string | null): OutlookContactsCursor {
    this.changesRead = true;
    return { v: 1, link: null, since: this.justBefore(this.now()), incomplete: false, listedAt, live: this.justBefore(listedAt === null ? this.now() : Date.parse(listedAt)) };
  }

  /** One page of the contacts changed since the listing `st` began, or since the last run read them. */
  private async livePage(client: ConnectorClient, st: OutlookContactsCursor, budget: ItemBudget | undefined): Promise<PageResult> {
    // A listing begun before the changes were kept says when it began.
    const pass = this.livePass ??= { asked: this.justBefore(this.now()), link: `${this.firstPath(budget)}&$filter=${encodeURIComponent(`lastModifiedDateTime ge ${st.live ?? st.since}`)}` };
    const res = await graphGet(client, pass.link, { prefer: preferHeader({ maxPageSize: PAGE_SIZE }), maxBytes: MAX_RESPONSE_BYTES });
    if (res.status === 400 || res.status === 410 || res.class === "forbidden") {
      // The listing reads everything anyway, so it goes on.
      this.changesRead = true;
      return { ok: true, items: [], deletions: [], checkpoint: null, done: false };
    }
    if (res.class !== "ok") return { ok: false, response: res };
    if (!isRecord(res.body) || !Array.isArray(res.body.value)) return invalid(res, "contacts");
    const { items } = this.read(res.body.value);
    const nextRaw = res.body["@odata.nextLink"];
    if (nextRaw !== undefined) {
      const next = graphLinkPath(nextRaw);
      if (next === null) return invalid(res, "contacts (next link off Graph or too long)");
      pass.link = next;
      return { ok: true, items, deletions: [], checkpoint: null, done: false };
    }
    this.changesRead = true;
    return { ok: true, items, deletions: [], checkpoint: JSON.stringify({ ...st, live: pass.asked }), done: false };
  }

  private firstPath(budget: ItemBudget | undefined): string {
    const top = Math.max(1, Math.min(PAGE_SIZE, budget?.perRun ?? PAGE_SIZE));
    return `/v1.0/me/contacts?$select=${SELECT}&$top=${top}`;
  }

  private contactItem(raw: Json, c: Contact, externalId: string, nowIso: string): SyncItem {
    try {
      return syncItemFromPage(renderContact(this.ctx, { ...c, id: externalId }, nowIso), str(raw.changeKey), { enrich: true });
    } catch (e) {
      return { externalId, version: null, failure: { code: "render_failed", message: `the contact could not be rendered (${e instanceof Error ? e.name : "error"})` } };
    }
  }

  /** One held contact by its id. */
  async refetch({ client, externalId }: RefetchContext): Promise<RefetchResult | null> {
    if (this.streams().length === 0 || !externalId.startsWith(OUTLOOK_CONTACT_PREFIX)) return null;
    const id = externalId.slice(OUTLOOK_CONTACT_PREFIX.length);
    const res = await graphGet(client, `/v1.0/me/contacts/${encodeURIComponent(id)}?$select=${SELECT}`, { prefer: preferHeader({ maxPageSize: PAGE_SIZE }), maxBytes: MAX_RESPONSE_BYTES });
    if (res.class !== "ok") return proofRefusal(res) === null ? { kind: "missing" } : { kind: "failed", response: res };
    const contact = isRecord(res.body) ? contactFromGraph(res.body) : null;
    if (contact === null) return { kind: "failed", response: { ...res, class: "challenge", body: null, error: "unexpected contact response" } };
    return { kind: "item", item: this.contactItem(res.body as Json, contact, externalId, new Date(this.now()).toISOString()) };
  }

  async proveContainer({ client }: ProofContext): Promise<ContainerVerdict> {
    return containerOpen(await graphGet(client, "/v1.0/me/contacts?$select=id&$top=1"));
  }

  async proveGone({ client, externalId }: ProofContext): Promise<ProofVerdict> {
    const res = await graphGet(client, `/v1.0/me/contacts/${encodeURIComponent(externalId.slice(OUTLOOK_CONTACT_PREFIX.length))}?$select=id`);
    return proofRefusal(res) ?? { verdict: res.class === "ok" ? "alive" : "gone" };
  }

  async page({ client, cursor, budget }: Parameters<SyncAdapter["page"]>[0]): Promise<PageResult> {
    const stored = parseOutlookContactsCursor(cursor);
    let st: OutlookContactsCursor;
    if (stored !== null && stored.link !== null) {
      if (!this.changesRead) return this.livePage(client, stored, budget);
      st = stored;
    }
    else if (stored !== null && stored.listedAt !== null && this.now() - Date.parse(stored.listedAt) < LIST_EVERY_MS) {
      // Listed within the last six hours: nothing is asked.
      return { ok: true, items: [], deletions: [], checkpoint: null, done: true };
    } else st = this.start(stored?.listedAt ?? null);
    const prefer = preferHeader({ maxPageSize: PAGE_SIZE });
    let res = await graphGet(client, st.link ?? this.firstPath(budget), { prefer, maxBytes: MAX_RESPONSE_BYTES });
    if (st.link !== null && (res.status === 404 || res.status === 410)) {
      st = { ...this.start(st.listedAt), ...(st.live === undefined ? {} : { live: st.live }) };
      res = await graphGet(client, this.firstPath(budget), { prefer, maxBytes: MAX_RESPONSE_BYTES });
    }
    if (res.class !== "ok") return { ok: false, response: res };
    if (!isRecord(res.body) || !Array.isArray(res.body.value)) return invalid(res, "contacts");

    const { items, unnamed } = this.read(res.body.value);
    // A contact the adapter cannot name: this listing must not delete anything.
    const incomplete = st.incomplete || unnamed;
    const nextRaw = res.body["@odata.nextLink"];
    if (nextRaw !== undefined) {
      const next = graphLinkPath(nextRaw);
      if (next === null) return invalid(res, "contacts (next link off Graph or too long)");
      return { ok: true, items, deletions: [], checkpoint: JSON.stringify({ ...st, link: next, incomplete }), done: false };
    }
    const reconcile = st.since !== null && !incomplete ? { prefix: OUTLOOK_CONTACT_PREFIX, unseenSince: st.since } : null;
    // `incomplete` stays on the rest point so a dry run can tell; the next listing starts clean.
    const rest: OutlookContactsCursor = { v: 1, link: null, since: null, incomplete, listedAt: new Date(this.now()).toISOString() };
    return { ok: true, items, deletions: [], checkpoint: JSON.stringify(rest), done: true, ...(reconcile ? { reconcile } : {}) };
  }

  /** The items in a page of contacts; `unnamed` when it holds one the adapter cannot name. */
  private read(contacts: readonly unknown[]): { items: SyncItem[]; unnamed: boolean } {
    const items: SyncItem[] = [];
    const nowIso = new Date(this.now()).toISOString();
    let unnamed = false;
    for (const raw of contacts) {
      const c = isRecord(raw) ? contactFromGraph(raw) : null;
      if (c === null) unnamed = true;
      else items.push(this.contactItem(raw as Json, c, `${OUTLOOK_CONTACT_PREFIX}${c.id}`, nowIso));
    }
    return { items, unnamed };
  }
}

export function outlookContactsAdapter(account: SyncAccount, opts: Partial<AdapterContext> = {}): SyncAdapter {
  return new OutlookContactsAdapter(account, opts.now ?? Date.now);
}
