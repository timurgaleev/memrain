/**
 * The Google Contacts adapter: the account's contacts (People API
 * `people.connections.list`, developers.google.com/people/api/rest/v1/
 * people.connections/list) as one stream, one person page per contact
 * (render.ts renderContact), in the account's owner-only contacts source.
 *
 *   - Nothing syncs until the owner confirmed the dry run
 *     (`memrain connectors contacts <account> --apply --plan-hash H` sets
 *     `contacts_confirmed`): until then the account has no stream.
 *   - A full listing pages with `pageToken` (one page size for the whole
 *     listing, as Google binds a page token to its request); its last page
 *     carries `nextSyncToken`. Later passes send it as `syncToken`, and a
 *     contact deleted since comes back with `metadata.deleted`, which the
 *     engine routes through the upstream deletion path (a recoverable soft
 *     delete, past the mass-delete guard).
 *   - Google expires a sync token after about seven days and then answers 410,
 *     or 400 with reason EXPIRED_SYNC_TOKEN: the adapter lists everything
 *     again; once that listing is through, every stored contact it did not see
 *     is missing (deletions made while the token was dead are never reported).
 *   - A missing contact is asked about by its resource name (proveGone). The
 *     address book is the account's own, so a 404 there, while the address book
 *     itself answers, is a deletion.
 *     A page token Google no longer takes (400 on a listing) restarts that
 *     listing. No other error resets anything.
 *   - A listing can take several runs. Each of them first reads the contacts
 *     changed since the last one, newest change first (`live`, livePage), so a
 *     new contact does not wait for the listing to end. A deletion does: only
 *     a sync token or the listing's end reports it.
 *   - Values a card only inherits from a linked Google account (READ_SOURCE_TYPE
 *     PROFILE, ACCOUNT, DOMAIN_PROFILE) are not the contact's own and are left
 *     out, so a reused address cannot claim someone else.
 */
import type { ConnectorClient, ConnectorResponse } from "../client.ts";
import { renderContact } from "../render.ts";
import { syncItemFromPage } from "../sync-item.ts";
import { refScope, type Contact, type ConnectorContext } from "../model.ts";
import type { ItemBudget, PageResult, RefetchContext, RefetchResult, SyncAccount, SyncAdapter, SyncItem } from "../sync-engine.ts";
import { containerOpen, proofRefusal, type ContainerVerdict, type ProofContext, type ProofVerdict } from "../settle-held.ts";
import type { AdapterContext } from "../providers.ts";

export const GOOGLE_CONTACTS_SERVICE = "contacts";
export const GOOGLE_CONTACTS_READONLY = "https://www.googleapis.com/auth/contacts.readonly";
export const PEOPLE_API_ORIGIN = "https://people.googleapis.com";
export const CONTACTS_STREAM = "contacts";
/** Set by the confirmed dry run (commands/connectors-contacts.ts); no stream syncs before it. */
export const CONTACTS_CONFIRMED = "contacts_confirmed";
export const GOOGLE_CONTACT_PREFIX = "gpeople:";
export const PERSON_FIELDS = "names,emailAddresses,phoneNumbers,organizations,metadata";

const PAGE_SIZE = 200;
const MAX_CURSOR_FIELD = 4096;
const RECONCILE_CLOCK_MARGIN_MS = 5 * 60_000;
/** After a listing that could not delete, the next one comes this much later. */
const RELIST_RETRY_MS = 86_400_000;
const RESOURCE_RE = /^people\/[\w-]{1,200}$/;
const LINKED_PROFILE_SOURCES = new Set(["ACCOUNT", "PROFILE", "DOMAIN_PROFILE"]);

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/**
 * `list` — a full listing at `pageToken`; `since` set when it replaces earlier
 *          state (a dead sync token), so what it did not see is missing.
 * `sync` — the changes after `token`, at `pageToken` mid-pass.
 * `size` is the page size the listing began with: Google wants every later
 * request of a listing, and of its sync token's passes, to repeat it.
 * `incomplete` is set once a listing met an entry it could not name; its end
 * then counts nothing as missing, and the sync token it leaves carries `relistAfter`, a
 * day later, when a listing that replaces the stored state runs again.
 * `live`, on a listing: what changed before it was read already.
 */
export interface ContactsCursor {
  v: 1;
  mode: "list" | "sync";
  token: string | null;
  pageToken: string | null;
  since: string | null;
  size: number;
  incomplete: boolean;
  relistAfter: string | null;
  live?: string;
}

export function parseContactsCursor(cursor: string | null): ContactsCursor | null {
  if (cursor === null || cursor === "") return null;
  let raw: unknown;
  try {
    raw = JSON.parse(cursor);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.v !== 1 || (raw.mode !== "list" && raw.mode !== "sync")) return null;
  const field = (v: unknown) => v === null || (typeof v === "string" && v !== "" && v.length <= MAX_CURSOR_FIELD);
  if (!field(raw.token) || !field(raw.pageToken) || !field(raw.since)) return null;
  if (raw.mode === "sync" && raw.token === null) return null;
  if (raw.since !== null && Number.isNaN(Date.parse(raw.since as string))) return null;
  if (typeof raw.size !== "number" || !Number.isInteger(raw.size) || raw.size < 1 || raw.size > PAGE_SIZE || typeof raw.incomplete !== "boolean") return null;
  const relistAfter = raw.relistAfter ?? null;
  if (relistAfter !== null && (typeof relistAfter !== "string" || Number.isNaN(Date.parse(relistAfter)))) return null;
  return {
    v: 1, mode: raw.mode, token: raw.token as string | null, pageToken: raw.pageToken as string | null, since: raw.since as string | null,
    size: raw.size, incomplete: raw.incomplete, relistAfter,
    ...(typeof raw.live === "string" && !Number.isNaN(Date.parse(raw.live)) ? { live: raw.live } : {}),
  };
}

/** Google's own word that the sync token is gone; nothing else resets it. */
export function isSyncTokenExpired(res: ConnectorResponse): boolean {
  if (res.status === 410) return true;
  if (res.status !== 400 || !isRecord(res.errorBody) || !isRecord(res.errorBody.error)) return false;
  const err = res.errorBody.error;
  const details = Array.isArray(err.details) ? err.details : [];
  return details.some((d) => isRecord(d) && d.reason === "EXPIRED_SYNC_TOKEN")
    || (typeof err.message === "string" && /^Sync token (?:is )?expired\b/i.test(err.message));
}

function invalid(res: ConnectorResponse, what: string): PageResult {
  return { ok: false, response: { ...res, class: "challenge", body: null, error: `unexpected ${what} response` } };
}

/** A card's own values (not those a linked account lends it), as the People API returns them. */
export function contactFromPerson(p: Json): Contact | null {
  const resourceName = str(p.resourceName);
  if (resourceName === null || !RESOURCE_RE.test(resourceName)) return null;
  const own = (entries: unknown, value: (e: Json) => string): string[] => {
    const all = (Array.isArray(entries) ? entries : []).filter(isRecord);
    const valid = all.map((e) => ({ e, v: value(e) })).filter((x) => x.v !== "");
    const card = valid.filter((x) => !LINKED_PROFILE_SOURCES.has(String((isRecord(x.e.metadata) && isRecord(x.e.metadata.source) ? x.e.metadata.source.type : "") ?? "")));
    return [...new Set(card.map((x) => x.v))];
  };
  const emails = own(p.emailAddresses, (e) => (str(e.value) ?? "").trim().toLowerCase()).filter((v) => v.includes("@"));
  const phones = own(p.phoneNumbers, (e) => (str(e.canonicalForm) ?? str(e.value) ?? "").trim());
  const primary = (entries: unknown): Json | null => {
    const all = (Array.isArray(entries) ? entries : []).filter(isRecord);
    return all.find((e) => isRecord(e.metadata) && e.metadata.primary === true) ?? all[0] ?? null;
  };
  const name = primary(p.names);
  const org = primary(p.organizations);
  const meta = isRecord(p.metadata) ? p.metadata : {};
  const sources = Array.isArray(meta.sources) ? meta.sources.filter(isRecord) : [];
  const updated = sources.map((s) => str(s.updateTime)).filter((t): t is string => t !== null && Number.isFinite(Date.parse(t))).sort().at(-1) ?? null;
  return {
    id: resourceName,
    displayName: name ? str(name.displayName) : null,
    emails,
    phones,
    organization: org ? str(org.name) : null,
    title: org ? str(org.title) : null,
    updatedAt: updated,
  };
}

/** The names Google gave this contact before. */
function previousNames(p: Json): string[] {
  const names = isRecord(p.metadata) && Array.isArray(p.metadata.previousResourceNames) ? p.metadata.previousResourceNames : [];
  return names.filter((n): n is string => typeof n === "string" && RESOURCE_RE.test(n) && n !== p.resourceName);
}

/** Whether Google's answer for the contact `name` says it is deleted, or goes by another name now. */
function isGone(p: Json, name: string): boolean {
  return (isRecord(p.metadata) && p.metadata.deleted === true) || previousNames(p).includes(name);
}

class GoogleContactsAdapter implements SyncAdapter {
  private readonly ctx: ConnectorContext;
  /** Whether this run has read what changed. */
  private changesRead = false;
  /** Where that read stands; only its end is stored, so a run cut short starts it over. */
  private livePass: { asked: string; pageToken: string | null } | null = null;

  constructor(private readonly account: SyncAccount, private readonly now: () => number) {
    this.ctx = { service: "google_contacts", accountLabel: account.accountLabel ?? "", refScope: refScope(account.config) };
  }

  streams(): string[] {
    return this.account.config?.[CONTACTS_CONFIRMED] === true ? [CONTACTS_STREAM] : [];
  }

  firstListing(cursor: string): boolean {
    const st = parseContactsCursor(cursor);
    return st !== null && st.mode === "list" && st.since === null;
  }

  /** Before a run lists on, or begins a listing that replaces its state, it reads what changed. */
  loadsOld(_stream: string, cursor: string | null): boolean | undefined {
    const st = parseContactsCursor(cursor);
    return st !== null && (st.mode === "list" || this.relistDue(st)) ? this.changesRead : undefined;
  }

  /** Whether the last listing could not say what is gone, and its retry is due. */
  private relistDue(st: ContactsCursor): boolean {
    return st.mode === "sync" && st.pageToken === null && st.relistAfter !== null && this.now() >= Date.parse(st.relistAfter);
  }

  /** A moment ago, by a clock that may have stepped back. */
  private justBefore(): string {
    return new Date(this.now() - RECONCILE_CLOCK_MARGIN_MS).toISOString();
  }

  /** A new listing; `replace` when it stands in for earlier state, so what it did not see is missing. */
  private listing(replace: boolean, budget: ItemBudget | undefined): ContactsCursor {
    const size = Math.max(1, Math.min(PAGE_SIZE, budget?.perRun ?? PAGE_SIZE));
    const since = replace ? this.justBefore() : null;
    this.changesRead = true;
    return { v: 1, mode: "list", token: null, pageToken: null, since, size, incomplete: false, relistAfter: null, live: this.justBefore() };
  }

  /** One page of the contacts changed since the listing `st` began, or since the last run read them. */
  private async livePage(client: ConnectorClient, st: ContactsCursor): Promise<PageResult> {
    // A listing begun before the changes were kept: a day back, or when it says it began.
    const live = Date.parse(st.live ?? st.since ?? new Date(this.now() - RELIST_RETRY_MS).toISOString());
    const pass = this.livePass ??= { asked: this.justBefore(), pageToken: null };
    const q = new URLSearchParams({ personFields: PERSON_FIELDS, pageSize: String(st.size), sortOrder: "LAST_MODIFIED_DESCENDING" });
    if (pass.pageToken !== null) q.set("pageToken", pass.pageToken);
    const res = await client.get(`/v1/people/me/connections?${q.toString()}`);
    if (res.status === 400 || res.status === 410 || res.class === "forbidden") {
      // The listing reads everything anyway, so it goes on.
      this.changesRead = true;
      return { ok: true, items: [], deletions: [], checkpoint: null, done: false };
    }
    if (res.class !== "ok") return { ok: false, response: res };
    const body = res.body;
    if (!isRecord(body) || (body.connections !== undefined && !Array.isArray(body.connections))) return invalid(res, "connections");
    const changed = ((body.connections ?? []) as unknown[]).filter(isRecord).filter((p) => Date.parse(contactFromPerson(p)?.updatedAt ?? "") >= live);
    const { items, deletions } = this.read(changed);
    pass.pageToken = str(body.nextPageToken);
    if (changed.length > 0 && pass.pageToken !== null) return { ok: true, items, deletions, checkpoint: null, done: false };
    this.changesRead = true;
    return { ok: true, items, deletions, checkpoint: JSON.stringify({ ...st, live: pass.asked }), done: false };
  }

  private path(st: ContactsCursor): string {
    const q = new URLSearchParams({ personFields: PERSON_FIELDS, pageSize: String(st.size), requestSyncToken: "true" });
    if (st.mode === "sync") q.set("syncToken", st.token!);
    if (st.pageToken !== null) q.set("pageToken", st.pageToken);
    return `/v1/people/me/connections?${q.toString()}`;
  }

  private contactItem(p: Json, contact: Contact, externalId: string, nowIso: string): SyncItem {
    try {
      return syncItemFromPage(renderContact(this.ctx, { ...contact, id: externalId }, nowIso), str(p.etag), { enrich: true });
    } catch (e) {
      return { externalId, version: str(p.etag), failure: { code: "render_failed", message: `the contact could not be rendered (${e instanceof Error ? e.name : "error"})` } };
    }
  }

  /** One held contact by its resource name. */
  async refetch({ client, externalId }: RefetchContext): Promise<RefetchResult | null> {
    const name = externalId.slice(GOOGLE_CONTACT_PREFIX.length);
    if (this.streams().length === 0 || !externalId.startsWith(GOOGLE_CONTACT_PREFIX) || !RESOURCE_RE.test(name)) return null;
    const res = await client.get(`/v1/${name}?${new URLSearchParams({ personFields: PERSON_FIELDS }).toString()}`);
    // Google's own 404 and nothing else: missing, and asked about by proveGone.
    if (res.class !== "ok") return proofRefusal(res) === null ? { kind: "missing" } : { kind: "failed", response: res };
    if (isRecord(res.body) && isGone(res.body, name)) return { kind: "deleted" };
    const contact = isRecord(res.body) ? contactFromPerson(res.body) : null;
    if (contact === null) return { kind: "failed", response: { ...res, class: "challenge", body: null, error: "unexpected contact response" } };
    return { kind: "item", item: this.contactItem(res.body as Json, contact, externalId, new Date(this.now()).toISOString()) };
  }

  /** The address book itself, by the smallest read of it. */
  async proveContainer({ client }: ProofContext): Promise<ContainerVerdict> {
    return containerOpen(await client.get("/v1/people/me/connections?pageSize=1&personFields=metadata"));
  }

  async proveGone({ client, externalId }: ProofContext): Promise<ProofVerdict> {
    const name = externalId.slice(GOOGLE_CONTACT_PREFIX.length);
    const res = await client.get(`/v1/${name}?personFields=metadata`);
    const refused = proofRefusal(res);
    if (refused !== null) return refused;
    if (res.class !== "ok" || (isRecord(res.body) && isGone(res.body, name))) return { verdict: "gone" };
    if (!isRecord(res.body) || res.body.resourceName !== name) return { verdict: "postponed", why: "unreadable" };
    return { verdict: "alive" };
  }

  async page({ client, cursor, budget }: Parameters<SyncAdapter["page"]>[0]): Promise<PageResult> {
    const stored = parseContactsCursor(cursor);
    let st = stored ?? this.listing(false, budget);
    if (st.mode === "list" && !this.changesRead) return this.livePage(client, st);
    // The last listing could not say what is gone: list everything again, replacing the stored state.
    if (this.relistDue(st) && this.changesRead) st = this.listing(true, budget);
    let res = await client.get(this.path(st));
    if (st.mode === "sync" && isSyncTokenExpired(res)) {
      st = this.listing(true, budget);
      res = await client.get(this.path(st));
    } else if (st.pageToken !== null && (res.status === 400 || res.status === 410)) {
      // A page token Google no longer takes: that listing or changes pass starts over.
      st = { ...st, pageToken: null, incomplete: false };
      res = await client.get(this.path(st));
    }
    if (res.class !== "ok") return { ok: false, response: res };
    const body = res.body;
    if (!isRecord(body) || (body.connections !== undefined && !Array.isArray(body.connections))) return invalid(res, "connections");

    const { items, deletions, unnamed } = this.read((body.connections ?? []) as unknown[]);
    const incomplete = st.incomplete || unnamed;

    const next = str(body.nextPageToken);
    if (next !== null) {
      if (next.length > MAX_CURSOR_FIELD) return invalid(res, "connections (page token too long)");
      return { ok: true, items, deletions, checkpoint: JSON.stringify({ ...st, pageToken: next, incomplete }), done: false };
    }
    const token = str(body.nextSyncToken);
    // Without it the next run could only list everything again.
    if (token === null || token.length > MAX_CURSOR_FIELD) return invalid(res, "connections (no usable sync token on the last page)");
    // A listing that met an unnamed entry is tried again, replacing state, a day later; `incomplete` stays
    // on the rest point so a dry run can tell.
    const listedIncomplete = st.mode === "list" ? incomplete : st.incomplete;
    const relistAfter = st.mode === "list" ? (incomplete ? new Date(this.now() + RELIST_RETRY_MS).toISOString() : null) : st.relistAfter;
    const rest: ContactsCursor = { v: 1, mode: "sync", token, pageToken: null, since: null, size: st.size, incomplete: listedIncomplete, relistAfter };
    const reconcile = st.mode === "list" && st.since !== null && !incomplete ? { prefix: GOOGLE_CONTACT_PREFIX, unseenSince: st.since } : null;
    this.changesRead = true;
    // The changes are read: a listing that is due begins in this run.
    return { ok: true, items, deletions, checkpoint: JSON.stringify(rest), done: !this.relistDue(rest), ...(reconcile ? { reconcile } : {}) };
  }

  /** The items and deletions in a page of cards; `unnamed` when it holds an entry the adapter cannot name. */
  private read(connections: readonly unknown[]): { items: SyncItem[]; deletions: string[]; unnamed: boolean } {
    const items: SyncItem[] = [];
    const deletions: string[] = [];
    const nowIso = new Date(this.now()).toISOString();
    let unnamed = false;
    for (const raw of connections) {
      const p = isRecord(raw) ? raw : null;
      const resourceName = p === null ? null : str(p.resourceName);
      if (p === null || resourceName === null || !RESOURCE_RE.test(resourceName)) {
        // An entry the adapter cannot name: this listing must not take anything for missing.
        unnamed = true;
        continue;
      }
      const externalId = `${GOOGLE_CONTACT_PREFIX}${resourceName}`;
      // Google can rename a contact's resource; the old name's page goes, the new one is written.
      for (const old of previousNames(p)) deletions.push(`${GOOGLE_CONTACT_PREFIX}${old}`);
      if (isRecord(p.metadata) && p.metadata.deleted === true) {
        deletions.push(externalId);
        continue;
      }
      const contact = contactFromPerson(p);
      if (contact === null) continue;
      items.push(this.contactItem(p, contact, externalId, nowIso));
    }
    return { items, deletions, unnamed };
  }
}

export function googleContactsAdapter(account: SyncAccount, opts: Partial<AdapterContext> = {}): SyncAdapter {
  return new GoogleContactsAdapter(account, opts.now ?? Date.now);
}
