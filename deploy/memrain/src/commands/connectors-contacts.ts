/**
 * `memrain connectors contacts <account-id> [--apply --plan-hash H] [--json]`
 *
 * The dry run a contacts account (Google Contacts, Outlook contacts) needs
 * before its first sync. It lists the whole address book from the provider
 * and writes no page, link or review (a token refresh still renews the stored
 * credential, as any call to the provider does), and reports
 *
 *   contacts         contacts listed
 *   would_create     person pages the first sync would create (new contacts)
 *   would_update     contact pages already stored that it would rewrite
 *   would_link       contacts whose email or phone exactly one person page of
 *                    the brain declares: linked `same_as` to that page
 *   ambiguous        contacts two or more person pages match: no link, listed
 *                    for the owner in contact_identity_reviews
 *   no_match         contacts no person page matches: they stand alone
 *   no_keys          contacts with no personal email or phone to match on
 *
 * and a plan hash. `--apply --plan-hash H` lists again, refuses unless the
 * hash still matches and the listing is complete (every entry read), and only then sets
 * `contacts_confirmed` on the account, which is what lets its sync start.
 * The output also lists the contacts waiting for the owner from earlier
 * syncs (slugs and titles only). Run it in the container: it reads the
 * account's token.
 *
 * Exit codes: 0 dry run or applied; 1 refused (stale hash, incomplete
 * listing, provider error, not a contacts account); 2 usage.
 */
import { createHash } from "node:crypto";
import { loadConfig } from "../core/config.ts";
import type { Engine } from "../core/engine/interface.ts";
import { Storage } from "../core/storage.ts";
import type { ConnectorClient, FetchFn } from "../core/connectors/client.ts";
import { getAccount, setAccountConfig } from "../core/connectors/accounts.ts";
import { classifyContact, listContactReviews, type ContactReview } from "../core/connectors/contacts.ts";
import { CONTACTS_CONFIRMED, CONTACTS_STREAM, GOOGLE_CONTACTS_SERVICE } from "../core/connectors/google/contacts.ts";
import { OUTLOOK_CONTACTS_SERVICE } from "../core/connectors/microsoft/contacts.ts";
import { builtinProviders, type ProviderRegistry } from "../core/connectors/providers.ts";
import { connectorRuntime, toSyncAccount } from "../core/connectors/runtime.ts";
import type { SyncAccount, SyncAdapter } from "../core/connectors/sync-engine.ts";
import { loadKek, type Kek } from "../core/connectors/vault.ts";
import { withStorage } from "./with-storage.ts";

/** Listing pages read at most; past this the dry run is incomplete and cannot be applied. */
export const MAX_CONTACT_PAGES = 100;

export interface ContactsPreview {
  account_id: string;
  confirmed: boolean;
  contacts: number;
  would_create: number;
  would_update: number;
  would_link: number;
  ambiguous: number;
  no_match: number;
  no_keys: number;
  failed: number;
  /** The provider listed an entry the adapter could not name: the counts may be short. */
  incomplete: boolean;
  truncated: boolean;
  plan_hash: string;
  reviews_waiting: ContactReview[];
}

export interface ContactsCmdOptions {
  accountId: string | undefined;
  apply?: boolean;
  planHash?: string;
  json?: boolean;
  configPath?: string;
  /** Test seams: a Storage the caller opened and closes, recorded responses, a fixed clock, the key and providers. */
  storage?: Storage;
  fetch?: FetchFn;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  kek?: Kek;
  providers?: ProviderRegistry;
}

function refuse(msg: string, json: boolean | undefined, code: number, preview?: ContactsPreview): number {
  if (json) console.log(JSON.stringify({ ok: false, error: msg, ...(preview ? { preview } : {}) }, null, 2));
  else console.error(`memrain connectors contacts: ${msg}`);
  return code;
}

/** List the address book through the account's own adapter and say what the first sync would do. */
export async function previewContacts(engine: Engine, adapter: SyncAdapter, client: ConnectorClient, account: SyncAccount): Promise<ContactsPreview> {
  const p: ContactsPreview = {
    account_id: account.id, confirmed: account.config?.[CONTACTS_CONFIRMED] === true, contacts: 0, would_create: 0, would_update: 0,
    would_link: 0, ambiguous: 0, no_match: 0, no_keys: 0, failed: 0, incomplete: false, truncated: true, plan_hash: "", reviews_waiting: [],
  };
  const plan: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_CONTACT_PAGES; page++) {
    const r = await adapter.page({ client, account, stream: CONTACTS_STREAM, cursor, page });
    if (!r.ok) throw new Error(`the provider refused the listing (${r.response.error ?? `HTTP ${r.response.status}`})`);
    for (const item of r.items) {
      if (item.failure !== undefined) {
        p.failed++;
        continue;
      }
      if (item.unchanged || item.skipped !== undefined) continue;
      p.contacts++;
      const stored = await engine.query(`SELECT 1 FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL`, [item.slug, account.sourceId]);
      if (stored.rows.length > 0) p.would_update++;
      else p.would_create++;
      const truth = item.truth ?? {};
      const v = await classifyContact(engine, Array.isArray(truth["emails"]) ? truth["emails"] : [], Array.isArray(truth["phones"]) ? truth["phones"] : []);
      if (v.outcome === "linked") p.would_link++;
      else if (v.outcome === "ambiguous") p.ambiguous++;
      else if (v.outcome === "none") p.no_match++;
      else p.no_keys++;
      // The page as it would be written is part of what is approved, not only its identity.
      const page = createHash("sha256").update(JSON.stringify([item.title, item.body, stored.rows.length > 0])).digest("hex");
      plan.push(JSON.stringify([item.slug, page, v.outcome, v.outcome === "linked" ? v.person : v.outcome === "ambiguous" ? v.candidates : null]));
    }
    if (r.checkpoint !== null && (JSON.parse(r.checkpoint) as { incomplete?: unknown }).incomplete === true) p.incomplete = true;
    if (r.done) {
      p.truncated = false;
      break;
    }
    cursor = r.checkpoint;
  }
  plan.sort();
  p.plan_hash = createHash("sha256").update(plan.join("\n")).digest("hex").slice(0, 16);
  p.reviews_waiting = await listContactReviews(engine, account.sourceId);
  return p;
}

function printPreview(p: ContactsPreview, applied: boolean): void {
  console.log(`contacts ${p.account_id} (${applied ? "confirmed: the next sync starts" : p.confirmed ? "dry run; already confirmed" : "dry run; sync waits for --apply"})`);
  console.log(`  ${p.contacts} contact(s): create ${p.would_create}, rewrite ${p.would_update}`);
  console.log(`  identity: link ${p.would_link}, ambiguous ${p.ambiguous} (left for you), no match ${p.no_match}, no email or phone ${p.no_keys}`);
  if (p.failed > 0) console.log(`  ${p.failed} contact(s) could not be read`);
  if (p.truncated) console.log(`  the listing is incomplete (over ${MAX_CONTACT_PAGES} pages); --apply refuses`);
  for (const r of p.reviews_waiting) console.log(`  waiting: ${r.contact_slug} (${r.title ?? "untitled"}) -> ${r.candidates.join(", ")}`);
  if (!applied) console.log(`plan_hash ${p.plan_hash}`);
}

export async function runConnectorsContacts(opts: ContactsCmdOptions): Promise<number> {
  if (opts.accountId === undefined) return refuse("usage: connectors contacts <account-id> [--apply --plan-hash H] [--json]", opts.json, 2);
  if (opts.apply && !opts.planHash) return refuse("--apply needs the --plan-hash a dry run printed", opts.json, 2);
  if (!opts.apply && opts.planHash) return refuse("--plan-hash belongs to --apply", opts.json, 2);
  const env = opts.env ?? process.env;
  const kek = opts.kek ?? loadKek(env).kek;
  if (!kek) return refuse("no usable connector key (MEMRAIN_CONNECTOR_KEK or MEMRAIN_CONNECTOR_KEK_FILE)", opts.json, 1);
  const storage = opts.storage ?? new Storage(loadConfig(opts.configPath));
  const accountId = opts.accountId;
  return withStorage(storage, async () => {
    const engine = storage.engine();
    const account = await getAccount(engine, accountId);
    if (account === null) return refuse(`no connector account ${accountId}`, opts.json, 1);
    const contacts = (account.provider === "google" && account.services.includes(GOOGLE_CONTACTS_SERVICE))
      || (account.provider === "microsoft" && account.services.includes(OUTLOOK_CONTACTS_SERVICE));
    if (!contacts) return refuse(`account ${accountId} is not a contacts account`, opts.json, 1);
    const rt = connectorRuntime(storage, {
      kek, providers: opts.providers ?? builtinProviders(), env,
      ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.now ? { now: opts.now } : {}),
    });
    const sync = toSyncAccount(account);
    const deps = rt.depsFor(sync);
    let preview: ContactsPreview;
    try {
      const client = deps.client(sync, await deps.tokenSource(sync, () => {}));
      preview = await previewContacts(engine, deps.adapter, client, sync);
    } catch (e) {
      return refuse(e instanceof Error ? e.message : "the dry run failed", opts.json, 1);
    }
    if (opts.apply) {
      if (preview.truncated) return refuse(`the listing is incomplete (over ${MAX_CONTACT_PAGES} pages); nothing was changed`, opts.json, 1, preview);
      if (preview.incomplete || preview.failed > 0) {
        return refuse("the listing held contacts the connector could not read; nothing was changed, run the dry run again later", opts.json, 1, preview);
      }
      if (preview.plan_hash !== opts.planHash) return refuse("stale plan hash: the address book or the brain changed since the dry run; run it again", opts.json, 1, preview);
      await setAccountConfig(engine, account.id, { [CONTACTS_CONFIRMED]: true });
    }
    if (opts.json) console.log(JSON.stringify({ ok: true, dry_run: !opts.apply, applied: opts.apply === true, ...preview }, null, 2));
    else printPreview(preview, opts.apply === true);
    return 0;
  }, { owned: opts.storage === undefined });
}
