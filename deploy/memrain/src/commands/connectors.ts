/**
 * `memrain connectors github sync <owner/repo> --source ID [--token-file F]
 *                               [--full] [--dry-run] [--json]`
 * `memrain connectors status [--json]`
 * `memrain connectors redact-meetings [--source ID] [--apply --yes] [--json]`
 * `memrain connectors gmail-widen <account-id> --days N [--apply --plan-hash H] [--json]`
 *   (connectors-gmail-widen.ts)
 * `memrain connectors facts <account-id> [--enable --cap USD | --disable | --forget [--export F]] [--apply] [--json]`
 *   (connectors-facts.ts)
 * `memrain connectors deletions <account-id> --prove [--limit N] [--json]`
 *
 * `deletions --prove` asks the provider about the account's deletions that
 * wait to be checked, as the next sync run would (settle-held.ts), and prints
 * how many it shows to be gone, still there, no longer to be opened, or gives
 * no answer about. It writes no item and no page; a token refresh still renews
 * the stored credential, as any call to the provider does. Exit 1 when the
 * account cannot be read.
 *
 * `redact-meetings` removes online-meeting credentials (ids, passcodes, PINs,
 * join links) from connector mail, calendar, chat and meeting pages stored before the
 * renderers stripped them. Dry run by default, with counts per source;
 * `--apply --yes` writes each changed page as a new version and re-mirrors it.
 *
 * `status` lists every connector account (state, last clean sync, last run,
 * a waiting reconnect, a Google Testing-mode grant about to end) and every
 * recipe connector's watermark and last run.
 *
 * A one-shot, operator-run mirror of a GitHub repository's issues and pull
 * requests into a `github` source (see src/core/connectors/). The token comes
 * from `--token-file` or MEMRAIN_GITHUB_TOKEN; it is held in memory for the run,
 * sent only to api.github.com, and never written, logged or printed.
 *
 * `--dry-run` fetches the whole list and renders it without opening the brain,
 * so it neither needs nor moves a watermark.
 *
 * Exit codes: 0 success or nothing_new; 1 partial or a usage error; 2
 * auth_required or forbidden (the credential or its grant needs attention).
 */
import { runConnectorsTiers } from "./connectors-tiers.ts";
import { statSync, readFileSync } from "node:fs";
import { loadConfig } from "../core/config.ts";
import type { EmbedFn } from "../core/indexer.ts";
import { OperationError } from "../core/operation-error.ts";
import { Storage } from "../core/storage.ts";
import type { FetchFn } from "../core/connectors/client.ts";
import {
  fetchIssuePages,
  githubClient,
  githubTarget,
  parseRepoRef,
  previewItems,
  syncGithub,
  type RepoRef,
} from "../core/connectors/github.ts";
import type { ConnectorRunStatus } from "../core/connectors/types.ts";
import { listConnectorStates } from "../core/connectors/watermark.ts";
import { grantExpiryText, idleEndText, keyEndText, listAccountStatus, runCountsText, type AccountStatus } from "../core/connectors/account-status.ts";
import { connectorsStatus, loadKek, type Kek } from "../core/connectors/vault.ts";
import { getAccount } from "../core/connectors/accounts.ts";
import { builtinProviders, type ProviderRegistry } from "../core/connectors/providers.ts";
import { connectorRuntime, toSyncAccount } from "../core/connectors/runtime.ts";
import { PROVE_PER_RUN, proveHeld } from "../core/connectors/settle-held.ts";
import { heldCounts } from "../core/connectors/sync-store.ts";
import { sweepMeetingCredentials, type MeetingRedactSweepResult } from "../core/connectors/meeting-redact-sweep.ts";
import { privateChatPagesInSharedSources } from "../core/connectors/slack/restamp.ts";
import { withStorage } from "./with-storage.ts";
import { runRotateKek } from "./connectors-vault.ts";
import { runGmailWiden } from "./connectors-gmail-widen.ts";
import { runConnectorFacts } from "./connectors-facts.ts";
import { runRevocationsCmd } from "./connectors-revocations.ts";
import { runConnectorsContacts } from "./connectors-contacts.ts";

export interface ConnectorsCmdOptions {
  /** `github`, `status`, `redact-meetings` or `rotate-kek`. */
  sub: string | undefined;
  /** `sync` under `github`. */
  action?: string;
  /** `owner/repo`. */
  target?: string;
  sourceId?: string;
  tokenFile?: string;
  full?: boolean;
  dryRun?: boolean;
  /** `redact-meetings`: write the changes (needs `yes`). */
  apply?: boolean;
  /** `tiers --apply`: the plan hash the preview printed. */
  expect?: string;
  yes?: boolean;
  json?: boolean;
  configPath?: string;
  /** Test seam: a Storage the caller opened and closes. */
  storage?: Storage;
  /** Test seams: recorded responses, a fake clock, a deterministic embedder. */
  fetch?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  embedFn?: EmbedFn;
  /** `rotate-kek`: the current and the new connector key files. */
  oldKekFile?: string;
  newKekFile?: string;
  /** `gmail-widen`: the new history window and the dry run's plan hash. */
  days?: string;
  planHash?: string;
  /** `facts`: what to change, the daily cap and the `--forget` export path. */
  enable?: boolean;
  disable?: boolean;
  forget?: boolean;
  cap?: string;
  exportPath?: string;
  /** `deletions`: ask the provider, and about how many items at most. */
  prove?: boolean;
  limit?: string;
  /** Test seams: the key, the environment and the providers. */
  kek?: Kek;
  env?: NodeJS.ProcessEnv;
  providers?: ProviderRegistry;
}

const MAX_TOKEN_FILE_BYTES = 4096;
/** Printable ASCII, no whitespace: a token that could not split a header. */
const TOKEN_RE = /^[\x21-\x7E]{1,1024}$/;

export function exitCodeFor(status: ConnectorRunStatus): number {
  if (status === "success" || status === "nothing_new") return 0;
  if (status === "partial") return 1;
  return 2;
}

function fail(msg: string, json: boolean | undefined): number {
  if (json) console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
  else console.error(`memrain connectors: ${msg}`);
  return 1;
}

/** The token, or an error message. Never echoes the token's content. */
export function readToken(tokenFile: string | undefined, env: NodeJS.ProcessEnv = process.env): { token: string } | { error: string } {
  let raw: string;
  if (tokenFile !== undefined) {
    let st;
    try {
      st = statSync(tokenFile);
    } catch {
      return { error: `cannot read --token-file ${tokenFile}` };
    }
    if (!st.isFile()) return { error: `--token-file ${tokenFile} is not a regular file` };
    if (st.size > MAX_TOKEN_FILE_BYTES) return { error: `--token-file ${tokenFile} is larger than ${MAX_TOKEN_FILE_BYTES} bytes` };
    try {
      raw = readFileSync(tokenFile, "utf-8");
    } catch {
      return { error: `cannot read --token-file ${tokenFile}` };
    }
  } else {
    raw = env.MEMRAIN_GITHUB_TOKEN ?? "";
  }
  const token = raw.trim();
  if (token === "") {
    return { error: tokenFile !== undefined ? `--token-file ${tokenFile} is empty` : "no token: set MEMRAIN_GITHUB_TOKEN or pass --token-file" };
  }
  if (!TOKEN_RE.test(token)) return { error: "the token contains whitespace or non-ASCII characters" };
  return { token };
}

async function runDryRun(ref: RepoRef, token: string, opts: ConnectorsCmdOptions): Promise<number> {
  const client = githubClient(token, clientSeams(opts));
  const fetched = await fetchIssuePages(client, ref, null);
  const preview = previewItems(ref, fetched.items);
  const status: ConnectorRunStatus =
    fetched.stopClass === "auth_required" || fetched.stopClass === "forbidden"
      ? fetched.stopClass
      : fetched.stopClass !== null || preview.rejected + preview.invalid > 0
        ? "partial"
        : preview.items === 0
          ? "nothing_new"
          : "success";
  if (opts.json) {
    console.log(
      JSON.stringify(
        { ok: exitCodeFor(status) === 0, dry_run: true, target: `${ref.owner}/${ref.repo}`, status, error_class: fetched.stopClass, http_status: fetched.stopStatus, error: fetched.stopError, preview },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `${ref.owner}/${ref.repo}: ${status} — ${preview.issues} issues, ${preview.pull_requests} pull requests, ` +
        `${preview.redactions} credentials to redact` +
        (preview.rejected > 0 ? `, ${preview.rejected} items would be refused` : "") +
        (fetched.stopError ? ` (stopped: ${fetched.stopError})` : "") +
        " — dry-run, nothing written",
    );
  }
  return exitCodeFor(status);
}

function clientSeams(opts: ConnectorsCmdOptions) {
  return {
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  };
}

async function runGithubSync(opts: ConnectorsCmdOptions): Promise<number> {
  if (opts.action !== "sync") return fail("github: subcommand required (sync <owner/repo>)", opts.json);
  if (!opts.target) return fail("github sync: <owner/repo> is required", opts.json);
  const ref = parseRepoRef(opts.target);
  if (ref === null) return fail(`github sync: ${JSON.stringify(opts.target.slice(0, 200))} is not <owner>/<repo>`, opts.json);
  if (!opts.sourceId) return fail("github sync: --source <id> is required (a source registered with --kind github)", opts.json);
  const tok = readToken(opts.tokenFile);
  if ("error" in tok) return fail(tok.error, opts.json);

  if (opts.dryRun) return runDryRun(ref, tok.token, opts);

  const sourceId = opts.sourceId;
  const storage = new Storage(loadConfig(opts.configPath));
  let result;
  try {
    // syncGithub checks the source before its first request, so a typo in
    // --source never spends API quota.
    result = await withStorage(storage, () =>
      syncGithub(storage, {
        ref,
        sourceId,
        client: githubClient(tok.token, clientSeams(opts)),
        ...(opts.full ? { full: true } : {}),
        ...(opts.now ? { now: opts.now } : {}),
        ...(opts.embedFn ? { embedFn: opts.embedFn } : {}),
      }),
    );
  } catch (e) {
    if (e instanceof OperationError) return fail(e.message, opts.json);
    throw e;
  }
  const code = exitCodeFor(result.status);
  if (opts.json) {
    console.log(JSON.stringify({ ok: code === 0, dry_run: false, ...result }, null, 2));
  } else {
    const c = result.counts;
    console.log(
      `${githubTarget(ref, sourceId)}: ${result.status} — ${c.items} items, ${c.pages_written} written, ` +
        `${c.pages_unchanged} unchanged, ${result.links_added} links added, ${result.redactions} credentials redacted` +
        (result.mirror_failures > 0 ? `, ${result.mirror_failures} not yet searchable` : "") +
        (result.error ? ` (stopped: ${result.error})` : ""),
    );
    for (const r of result.rejected) console.log(`  refused ${r.slug}: ${r.reason}`);
    for (const f of result.failed) {
      console.log(`  ${f.retryable ? "failed, retried next run" : "refused"} ${f.slug} (${f.code}): ${f.reason}`);
    }
    if (code === 2) console.log("  the token was refused or cannot read this repository; replace it and re-run");
  }
  return code;
}

/**
 * One account as the operator reads it in a terminal. `privateInSharedSource`
 * counts its pages marked private in a source that is not owner-only.
 */
export function accountStatusLine(a: AccountStatus, privateInSharedSource = 0): string[] {
  const head = `${a.provider} ${a.account_label} (${a.id.slice(0, 8)}) into ${a.source_id}: ${a.state}`;
  const run = a.last_run;
  const parts = [
    ...(a.services.length > 0 ? [`services ${a.services.join(", ")}`] : []),
    `last clean sync ${a.last_success_at ?? "never"}`,
    ...(run
      ? [`last run ${run.status}${run.stop_reason ? ` (${run.stop_reason})` : ""} at ${run.at}, ${runCountsText(run)}` + (run.error ? ` — ${run.error}` : "")]
      : ["no run recorded yet"]),
  ];
  const lines = [`${head}, ${parts.join(", ")}`];
  if (a.needs_reconnect) {
    lines.push(`  needs a reconnect since ${a.reconnect_since}${a.status_reason ? ` (${a.status_reason})` : ""}: reconnect it on Connected accounts in the admin panel; its data and cursors are kept`);
  }
  if (a.grant_expiry) lines.push(`  ${grantExpiryText(a.grant_expiry)}`);
  if (a.key_ends_at) lines.push(`  ${keyEndText(a.key_ends_at, Date.now())}`);
  if (a.idle_ends_at) lines.push(`  ${idleEndText(a.idle_ends_at, Date.now())}`);
  if (privateInSharedSource > 0) {
    lines.push(`  ${privateInSharedSource} private chat page(s) in source ${a.source_id}, which is not owner-only: page privacy is a label; restrict the source (memrain sources owner-only ${a.source_id} on)`);
  }
  return lines;
}

async function runStatus(opts: ConnectorsCmdOptions): Promise<number> {
  const storage = new Storage(loadConfig(opts.configPath));
  const { states, accounts, privateShared } = await withStorage(storage, async () => ({
    states: await listConnectorStates(storage.engine()),
    accounts: await listAccountStatus(storage.engine()),
    privateShared: await privateChatPagesInSharedSources(storage.engine()),
  }));
  const gate = connectorsStatus();
  if (opts.json) {
    console.log(JSON.stringify({
      ok: true, connectors_enabled: gate.enabled, connectors_reason: gate.reason, connectors: states, accounts,
      private_pages_in_shared_sources: Object.fromEntries(privateShared),
    }, null, 2));
    return 0;
  }
  if (states.length === 0 && accounts.length === 0) {
    console.log("no connector account and no connector has run");
    return 0;
  }
  // An account's "sync on" is its own switch; this says whether any sync can run in this process at all.
  console.log(gate.enabled ? "connectors: on" : `connectors: off (${gate.reason ?? "unknown"})`);
  if (accounts.length > 0) console.log("accounts:");
  for (const a of accounts) for (const line of accountStatusLine(a, privateShared.get(a.id) ?? 0)) console.log(`  ${line}`);
  if (states.length > 0) console.log("recipe connectors:");
  for (const s of states) {
    const run = s.last_run;
    console.log(
      `  ${s.recipe_id}: watermark ${s.watermark ?? "none"}` +
        (run ? `, last run ${run.status} at ${run.at}, last clean run ${run.last_success_at ?? "never"}` : "") +
        (s.refused.length > 0 ? `, ${s.refused.length} item(s) refused` : ""),
    );
  }
  return 0;
}

async function runDeletions(opts: ConnectorsCmdOptions): Promise<number> {
  const accountId = opts.action;
  if (accountId === undefined || opts.prove !== true) return fail("usage: connectors deletions <account-id> --prove [--limit N] [--json]", opts.json);
  const limit = opts.limit === undefined ? PROVE_PER_RUN : Number(opts.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) return fail("deletions: --limit is a whole number from 1 to 1000", opts.json);
  const env = opts.env ?? process.env;
  const kek = opts.kek ?? loadKek(env).kek;
  if (!kek) return fail("deletions: no usable connector key (MEMRAIN_CONNECTOR_KEK or MEMRAIN_CONNECTOR_KEK_FILE)", opts.json);
  const storage = opts.storage ?? new Storage(loadConfig(opts.configPath));
  return withStorage(storage, async () => {
    const engine = storage.engine();
    const account = await getAccount(engine, accountId);
    if (account === null) return fail(`deletions: no connector account ${accountId}`, opts.json);
    const rt = connectorRuntime(storage, { kek, providers: opts.providers ?? builtinProviders(), env, ...clientSeams(opts) });
    const sync = toSyncAccount(account);
    const deps = rt.depsFor(sync);
    if (deps.adapter.proveGone === undefined) return fail(`deletions: ${account.provider} cannot be asked whether an item is gone; its held deletions wait for a person`, opts.json);
    const waiting = (await heldCounts(engine, [account.id])).get(account.id)?.checking ?? 0;
    let run;
    try {
      const client = deps.client(sync, await deps.tokenSource(sync, () => {}));
      run = await proveHeld(engine, { adapter: deps.adapter, account: sync, client, now: new Date(opts.now?.() ?? Date.now()), limit });
    } catch (e) {
      return fail(`deletions: ${e instanceof Error ? e.message : "the dry run failed"}`, opts.json);
    }
    const { stopped, ...counts } = run;
    if (opts.json) {
      console.log(JSON.stringify({ ok: stopped === null, dry_run: true, account_id: account.id, waiting, ...counts, stopped: stopped?.error ?? null }, null, 2));
    } else {
      console.log(`deletions ${account.id} (dry run): ${waiting} waiting to be checked, ${run.asked} asked about`);
      console.log(`  gone ${run.gone}, still there ${run.alive}, no longer to be opened ${run.no_access}, no answer ${run.postponed}`);
      for (const [why, n] of Object.entries(run.reasons)) console.log(`  no answer: ${why} ${n}`);
      if (stopped !== null) console.log(`  stopped: ${stopped.error ?? "the provider refused the account"}`);
    }
    return stopped === null ? 0 : 1;
  }, { owned: opts.storage === undefined });
}

function printMeetingRedact(r: MeetingRedactSweepResult): void {
  console.log(`connector meeting credentials (${r.applied ? "apply" : "dry run"}): ${r.pages_changed} of ${r.pages_scanned} page(s), ${r.removals} credential(s)`);
  for (const [source, c] of Object.entries(r.by_source).sort(([a], [b]) => a.localeCompare(b))) {
    console.log(`  ${source}: ${c.pages_changed} of ${c.pages_scanned} page(s), ${c.removals} credential(s)`);
  }
  if (r.applied) {
    console.log(`  ${r.rewritten} page(s) written as a new version`);
    if (r.mirror_failed > 0) {
      console.log(`  ${r.mirror_failed} written page(s) not re-indexed yet: search returns their old text until the cycle's mirror-pages phase re-indexes them`);
    }
    if (r.moved > 0) console.log(`  ${r.moved} page(s) changed by a sync meanwhile; run again`);
  }
  if (r.pages_changed > 0) {
    console.log(`Older version snapshots keep their text.${r.applied ? "" : " Run with --apply --yes to write the redacted pages."}`);
  }
  for (const e of r.errors) console.log(`  ${e}`);
}

async function runRedactMeetings(opts: ConnectorsCmdOptions): Promise<number> {
  if (opts.apply && opts.dryRun) {
    console.error("memrain connectors redact-meetings: choose --apply or --dry-run (a run without --apply is the dry run)");
    return 2;
  }
  if (opts.apply && !opts.yes) {
    console.error("memrain connectors redact-meetings: --apply writes a new version of each changed page; add --yes to confirm (run without --apply first to review)");
    return 2;
  }
  const storage = opts.storage ?? new Storage(loadConfig(opts.configPath));
  return withStorage(storage, async () => {
    const r = await sweepMeetingCredentials(storage, {
      ...(opts.sourceId !== undefined ? { sourceId: opts.sourceId } : {}),
      apply: opts.apply === true,
      ...(opts.embedFn ? { mirror: { embedFn: opts.embedFn } } : {}),
    });
    if (opts.json) console.log(JSON.stringify({ ok: r.errors.length === 0, ...r }, null, 2));
    else printMeetingRedact(r);
    return r.errors.length + r.mirror_failed + r.moved > 0 ? 1 : 0;
  }, { owned: opts.storage === undefined });
}

export async function runConnectors(opts: ConnectorsCmdOptions): Promise<number> {
  if (opts.sub === "revocations") {
    return runRevocationsCmd({
      ...(opts.action !== undefined ? { action: opts.action } : {}), ...(opts.target !== undefined ? { target: opts.target } : {}),
      ...(opts.json ? { json: true } : {}), ...(opts.configPath ? { configPath: opts.configPath } : {}),
      ...(opts.storage ? { storage: opts.storage } : {}), ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
  }
  if (opts.sub === "gmail-widen") {
    if (opts.yes || (opts.dryRun && opts.apply)) {
      console.error("memrain connectors gmail-widen: choose --apply or --dry-run (a run without --apply is the dry run); --apply takes --plan-hash, not --yes");
      return 2;
    }
    return runGmailWiden({
      accountId: opts.action, days: opts.days,
      ...(opts.apply ? { apply: true } : {}), ...(opts.planHash !== undefined ? { planHash: opts.planHash } : {}),
      ...(opts.json ? { json: true } : {}), ...(opts.configPath ? { configPath: opts.configPath } : {}),
    });
  }
  if (opts.sub === "contacts") {
    if (opts.yes || opts.dryRun || opts.days !== undefined || opts.expect !== undefined) {
      console.error("memrain connectors contacts: takes <account-id>, then --apply --plan-hash <hash>, and --json");
      return 2;
    }
    return runConnectorsContacts({
      accountId: opts.action,
      ...(opts.apply ? { apply: true } : {}), ...(opts.planHash !== undefined ? { planHash: opts.planHash } : {}),
      ...(opts.json ? { json: true } : {}), ...(opts.configPath ? { configPath: opts.configPath } : {}),
      ...(opts.storage ? { storage: opts.storage } : {}), ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
  }
  if (opts.sub === "tiers") {
    if (opts.yes || opts.dryRun || opts.days !== undefined || opts.planHash !== undefined) {
      console.error("memrain connectors tiers: takes --preview, or --apply --expect <hash>, and --json");
      return 2;
    }
    return runConnectorsTiers({
      ...(opts.apply ? { apply: true } : {}), ...(opts.expect !== undefined ? { expect: opts.expect } : {}),
      ...(opts.json ? { json: true } : {}), ...(opts.configPath ? { configPath: opts.configPath } : {}),
      ...(opts.storage ? { storage: opts.storage } : {}),
    });
  }
  if (opts.expect !== undefined) {
    console.error("memrain connectors: --expect belongs to tiers --apply only");
    return 2;
  }
  if ((opts.days !== undefined || opts.planHash !== undefined) && opts.sub !== "gmail-widen") {
    console.error("memrain connectors: --days and --plan-hash belong to gmail-widen only");
    return 2;
  }
  if (opts.sub === "facts") {
    if (opts.yes) {
      console.error("memrain connectors facts: --yes is not used; --apply writes the change");
      return 2;
    }
    return runConnectorFacts({
      ...(opts.action !== undefined ? { accountId: opts.action } : {}),
      ...(opts.enable ? { enable: true } : {}),
      ...(opts.disable ? { disable: true } : {}),
      ...(opts.forget ? { forget: true } : {}),
      ...(opts.cap !== undefined ? { cap: opts.cap } : {}),
      ...(opts.exportPath !== undefined ? { exportPath: opts.exportPath } : {}),
      ...(opts.apply ? { apply: true } : {}),
      ...(opts.dryRun ? { dryRun: true } : {}),
      ...(opts.json ? { json: true } : {}),
      ...(opts.configPath !== undefined ? { configPath: opts.configPath } : {}),
      ...(opts.storage ? { storage: opts.storage } : {}),
    });
  }
  if ((opts.apply || opts.yes) && opts.sub !== "redact-meetings") {
    console.error("memrain connectors: --apply and --yes belong to redact-meetings and facts only");
    return 2;
  }
  if (opts.sub === "status") return runStatus(opts);
  if (opts.sub === "github") return runGithubSync(opts);
  if (opts.sub === "redact-meetings") return runRedactMeetings(opts);
  if (opts.sub === "rotate-kek") return runRotateKek(opts);
  if (opts.sub === "deletions") return runDeletions(opts);
  console.error("memrain connectors: subcommand required (github sync <owner/repo> | status | redact-meetings | rotate-kek | gmail-widen <account-id> | facts <account-id> | revocations | tiers | deletions <account-id>)");
  return 1;
}
