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
import { loadConfig } from "../core/config.ts";
import { Storage } from "../core/storage.ts";
import type { FetchFn } from "../core/connectors/client.ts";
import { getAccount, setAccountConfig } from "../core/connectors/accounts.ts";
import { confirmRefusal, isContactsAccount, MAX_CONTACT_PAGES, previewContacts, type ContactsPreview } from "../core/connectors/contacts-preview.ts";
import { CONTACTS_CONFIRMED } from "../core/connectors/google/contacts.ts";
import { builtinProviders, type ProviderRegistry } from "../core/connectors/providers.ts";
import { connectorRuntime, toSyncAccount } from "../core/connectors/runtime.ts";
import { loadKek, type Kek } from "../core/connectors/vault.ts";
import { withStorage } from "./with-storage.ts";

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
    if (!isContactsAccount(account)) return refuse(`account ${accountId} is not a contacts account`, opts.json, 1);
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
      const refusal = confirmRefusal(preview, opts.planHash);
      if (refusal) return refuse(refusal.message, opts.json, 1, preview);
      await setAccountConfig(engine, account.id, { [CONTACTS_CONFIRMED]: true });
    }
    if (opts.json) console.log(JSON.stringify({ ok: true, dry_run: !opts.apply, applied: opts.apply === true, ...preview }, null, 2));
    else printPreview(preview, opts.apply === true);
    return 0;
  }, { owned: opts.storage === undefined });
}
