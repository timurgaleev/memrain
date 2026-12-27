/**
 * `memrain connectors gmail-widen <account-id> --days N [--apply --plan-hash H] [--json]`
 *
 * Widen a Gmail account's history window (`config.gmail_history_days`, the
 * setting behind the admin's Mail history choice: the shared `history_days` never starts a backfill). The next
 * sync then backfills the mail between the new window floor and what the
 * account's listings have covered (google/gmail.ts). Without `--apply` this
 * is a dry run: it lists the message ids in that gap (ids only, no message is
 * read), groups them into threads, and reports
 *
 *   threads_in_range         threads with mail in the gap
 *   already_stored_spanning  of those, threads already stored: rendered again
 *                            with their older messages, never duplicated
 *   would_add                threads the backfill would add (at most: a thread
 *                            left with only Promotions or Social mail is not)
 *   would_move_in_backfill   stored threads the backfill re-renders under an
 *                            older month: the page moves to that month's slug
 *                            and the old one is soft-deleted (a thread whose
 *                            older mail is only in Promotions or Social is not
 *                            listed, so the backfill leaves it; a later reply
 *                            can still move it)
 *   quota_units, est_embed_usd  what the backfill costs in Gmail quota and
 *                            embeddings (under the account's own caps)
 *
 * and a plan hash. `--apply --plan-hash H` lists the gap again, refuses when
 * the hash no longer matches, the listing is incomplete, or the cursor keeps
 * no floor to widen from, and only then sets `gmail_history_days`. Run it in
 * the container: it reads the account's token.
 *
 * Exit codes: 0 dry run or applied; 1 refused (stale hash, incomplete listing,
 * no floor, Gmail error, not a Gmail account); 2 usage.
 */
import { loadConfig } from "../core/config.ts";
import { Storage } from "../core/storage.ts";
import type { FetchFn } from "../core/connectors/client.ts";
import { getAccount, setAccountConfig } from "../core/connectors/accounts.ts";
import { builtinProviders, type ProviderRegistry } from "../core/connectors/providers.ts";
import { connectorRuntime, toSyncAccount } from "../core/connectors/runtime.ts";
import { loadKek, type Kek } from "../core/connectors/vault.ts";
import { GMAIL_HISTORY_DAYS, GOOGLE_GMAIL_SERVICE, MAX_MAIL_HISTORY_DAYS } from "../core/connectors/google/gmail.ts";
import { MAX_LIST_PAGES, previewGmailWiden, type GmailWidenPreview } from "../core/connectors/google/gmail-widen.ts";
import { withStorage } from "./with-storage.ts";

export interface GmailWidenOptions {
  accountId: string | undefined;
  days: string | undefined;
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
  sleep?: (ms: number) => Promise<void>;
}

function printPreview(p: GmailWidenPreview, applied: boolean): void {
  console.log(`gmail-widen ${p.account_id} (${applied ? "applied" : "dry run"}): gmail_history_days ${p.current_days} -> ${p.days}`);
  if (p.cursor_state === "no_floor") console.log("  the account's cursor keeps no window floor, so nothing can be widened from it; --apply refuses");
  console.log(`  window floor ${p.new_low}; listings cover mail from ${p.covered_low ?? "nothing yet (the first sync reads the whole window)"}`);
  console.log(`  threads in the gap: ${p.threads_in_range} (${p.already_stored_spanning} already stored, rendered again with older messages; ${p.would_add} to add at most)`);
  console.log(`  stored threads the backfill would move to an older month's page: ${p.would_move_in_backfill}`);
  console.log(`  cost: ${p.list_pages} listing page(s) read; about ${p.quota_units} Gmail quota units and $${p.est_embed_usd} of embeddings for the backfill`);
  if (p.truncated) console.log(`  the listing stopped at ${MAX_LIST_PAGES} pages: the counts are incomplete and --apply refuses`);
  console.log(`  plan hash: ${p.plan_hash}`);
  if (!applied && !p.truncated) console.log(`  apply with: memrain connectors gmail-widen ${p.account_id} --days ${p.days} --apply --plan-hash ${p.plan_hash}`);
}

function refuse(msg: string, json: boolean | undefined, code: number, preview?: GmailWidenPreview): number {
  if (json) console.log(JSON.stringify({ ok: false, error: msg, ...(preview ? { preview } : {}) }, null, 2));
  else console.error(`memrain connectors gmail-widen: ${msg}`);
  return code;
}

export async function runGmailWiden(opts: GmailWidenOptions): Promise<number> {
  const days = Number(opts.days);
  if (opts.accountId === undefined || opts.days === undefined || !Number.isInteger(days) || days < 1 || days > MAX_MAIL_HISTORY_DAYS) {
    return refuse(`usage: connectors gmail-widen <account-id> --days N (1..${MAX_MAIL_HISTORY_DAYS}) [--apply --plan-hash H] [--json]`, opts.json, 2);
  }
  if (opts.apply && !opts.planHash) return refuse("--apply needs the --plan-hash a dry run printed", opts.json, 2);
  if (!opts.apply && opts.planHash) return refuse("--plan-hash belongs to --apply", opts.json, 2);
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const kek = opts.kek ?? loadKek(env).kek;
  if (!kek) return refuse("no usable connector key (MEMRAIN_CONNECTOR_KEK or MEMRAIN_CONNECTOR_KEK_FILE)", opts.json, 1);
  const storage = opts.storage ?? new Storage(loadConfig(opts.configPath));
  const accountId = opts.accountId;
  return withStorage(storage, async () => {
    const engine = storage.engine();
    const account = await getAccount(engine, accountId);
    if (account === null) return refuse(`no connector account ${accountId}`, opts.json, 1);
    if (account.provider !== "google" || !account.services.includes(GOOGLE_GMAIL_SERVICE)) {
      return refuse(`account ${accountId} is not a Gmail account`, opts.json, 1);
    }
    const rt = connectorRuntime(storage, {
      kek, providers: opts.providers ?? builtinProviders(), env,
      ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.now ? { now: opts.now } : {}), ...(opts.sleep ? { sleep: opts.sleep } : {}),
    });
    const sync = toSyncAccount(account);
    const deps = rt.depsFor(sync);
    let preview: GmailWidenPreview;
    try {
      const client = deps.client(sync, await deps.tokenSource(sync, () => {}));
      preview = await previewGmailWiden(engine, client, account, days, { env, now: now() });
    } catch (e) {
      return refuse(e instanceof Error ? e.message : "the preview failed", opts.json, 1);
    }
    if (opts.apply) {
      if (preview.cursor_state === "no_floor") {
        return refuse("the account's cursor keeps no window floor, so no backfill can open from it; nothing was changed", opts.json, 1, preview);
      }
      if (preview.truncated) return refuse(`the listing is incomplete (over ${MAX_LIST_PAGES} pages); nothing was changed`, opts.json, 1, preview);
      if (preview.plan_hash !== opts.planHash) return refuse("stale plan hash: the gap changed since the dry run; preview again", opts.json, 1, preview);
      await setAccountConfig(engine, account.id, { [GMAIL_HISTORY_DAYS]: days });
    }
    if (opts.json) console.log(JSON.stringify({ ok: true, dry_run: !opts.apply, applied: opts.apply === true, ...preview }, null, 2));
    else printPreview(preview, opts.apply === true);
    return 0;
  }, { owned: opts.storage === undefined });
}
