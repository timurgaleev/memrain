/**
 * "How far back" of one connected account, for the admin's Connections page
 * (admin-connectors.ts), on an account the caller already checked.
 *
 *   report  the choice, how far loading got, how long the account's items are kept
 *   count   {days}                        counts what a longer Gmail or Outlook mail history adds; `done: false` with what it has so far
 *   save    {days, revision, keep_days}   stores the choice; the next sync loads what is missing
 *
 * Items kept for less than the chosen time would be deleted again, so a longer
 * history also sets how long this one account keeps them: the caller names it
 * in `keep_days`, or gets `keep_too_short`. `revision` names the settings the
 * choice was made from: the report's, or for a longer mail history the
 * count's. A shorter history stops loading older items and deletes nothing.
 */
import { createHash } from "node:crypto";
import { credentialMeta, setAccountConfig, type ConnectorAccount } from "../core/connectors/accounts.ts";
import { BACKFILL_DONE_KEY, BACKFILL_STARTED_KEY, backfillLimits, backfillStreams } from "../core/connectors/backfill.ts";
import { countOlderMail, type OlderMailCount } from "../core/connectors/google/gmail-widen.ts";
import { GMAIL_STREAM } from "../core/connectors/google/gmail.ts";
import { beforeLonger, countsMail, historyPatch, historyStart, historyState, historyWindow, isGmail, reachesFurther } from "../core/connectors/history.ts";
import { countOlderOutlookMail } from "../core/connectors/microsoft/mail-count.ts";
import { MAIL_FOLDER_IDS, MAIL_LEFT_OUT_IDS, outlookFolders, outlookMailStream } from "../core/connectors/microsoft/mail-folders.ts";
import { connectorRuntime, toSyncAccount } from "../core/connectors/runtime.ts";
import { ReauthRequiredError } from "../core/connectors/types.ts";
import type { Kek } from "../core/connectors/vault.ts";
import type { Engine } from "../core/engine/interface.ts";
import { RateLimiter } from "../mcp/rate_limit.ts";
import type { AccountActor } from "./connector-account-actions.ts";
import type { PickerDeps } from "./connector-pickers.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const NO_HISTORY = { error: "no_history", message: "This account reads everything that is there, so there is nothing to choose." };

async function revisionOf(engine: Engine, a: ConnectorAccount, days: number | null): Promise<string> {
  const granted = (await credentialMeta(engine, a.id))?.granted_at ?? null;
  const c = a.config;
  const settings = ["history_from", "history_days", "retention_days", "gmail_history_days", "gmail_retention_days", "folders", MAIL_FOLDER_IDS, MAIL_LEFT_OUT_IDS].map((k) => c[k] ?? null);
  return createHash("sha256").update(JSON.stringify([granted, a.source_id, a.account_label, a.member_id, a.status, settings, days])).digest("hex").slice(0, 16);
}

export async function historyReport(account: ConnectorAccount, deps: PickerDeps): Promise<Response> {
  const w = historyWindow(account, deps.providers);
  if (w === null) return json(NO_HISTORY, 400);
  const env = deps.env ?? process.env;
  const engine = deps.storage.engine();
  return json({
    account_id: account.id,
    kind: w.kind,
    limit: w.limit ?? null,
    counted: countsMail(account),
    items_per_day: Math.min(account.item_cap_daily, backfillLimits(env).perDay),
    revision: await revisionOf(engine, account, null),
    ...await historyState(engine, account, w, deps.providers, { env, now: Date.now() }),
  });
}

/** Where a longer choice cannot start: connectors off, or an account without access. */
function cannotLoad(account: ConnectorAccount, deps: PickerDeps): Response | null {
  if (!deps.status().enabled || deps.kek() === null) return json({ error: "connectors_disabled" }, 403);
  if (account.status !== "active") return json({ error: "not_connected", message: "Reconnect the account before loading older items." }, 409);
  return null;
}

/** A count that takes longer than this answers with what it has so far; the page asks again. */
const COUNT_WAIT_MS = 8_000;
/** An answer nobody came back for is dropped after this. */
const COUNT_KEEP_MS = 10 * 60_000;

interface MailCount {
  revision: string;
  stop: AbortController;
  threads: number;
  done: Promise<{ count: OlderMailCount } | { error: unknown }>;
}

/** The count running or just finished per account: a listing over years takes minutes, longer than one request may. */
const mailCounts = new Map<string, MailCount>();
/** Each new count lists years of mail at the provider; asking again how far one got is free. */
const countLimiter = new RateLimiter({ capacity: 30, refillPerSecond: 30 / 3600, ttlMs: 3_600_000 });

function countMail(account: ConnectorAccount, days: number, revision: string, kek: Kek, deps: PickerDeps): MailCount {
  const running = mailCounts.get(account.id);
  if (running && running.revision === revision) return running;
  running?.stop.abort();
  const job: MailCount = { revision, stop: new AbortController(), threads: 0, done: Promise.resolve({ error: null }) };
  job.done = (async () => {
    const env = deps.env ?? process.env;
    const rt = connectorRuntime(deps.storage, { kek, providers: deps.providers, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.env ? { env: deps.env } : {}) });
    const sync = toSyncAccount(account);
    const d = rt.depsFor(sync);
    const client = d.client(sync, await d.tokenSource(sync, () => {}));
    const now = Date.now();
    const read = { ...account, config: { ...sync.config } };
    const watch = { signal: job.stop.signal, onPage: (n: number) => { job.threads = n; } };
    return { count: isGmail(account)
      ? await countOlderMail(deps.storage.engine(), client, read, days, { env, now }, watch)
      : await countOlderOutlookMail(deps.storage.engine(), client, read, historyStart(days, now), { env, now }, watch) };
  })().catch((error: unknown) => ({ error }));
  mailCounts.set(account.id, job);
  void job.done.then(() => setTimeout(() => { if (mailCounts.get(account.id) === job) mailCounts.delete(account.id); }, COUNT_KEEP_MS).unref());
  return job;
}

/** The days a request names, when the account offers them. */
function chosenDays(body: Record<string, unknown> | null, choices: readonly number[]): number | Response {
  const days = body?.days;
  return typeof days === "number" && choices.includes(days) ? days : json({ error: "invalid_days", message: `days is one of: ${choices.join(", ")}` }, 400);
}

export async function historyCount(account: ConnectorAccount, deps: PickerDeps, body: Record<string, unknown> | null): Promise<Response> {
  const w = historyWindow(account, deps.providers);
  if (w === null) return json(NO_HISTORY, 400);
  if (!countsMail(account)) return json({ error: "not_counted", message: "Only mail can be counted before it is loaded." }, 400);
  const env = deps.env ?? process.env;
  const engine = deps.storage.engine();
  const state = await historyState(engine, account, w, deps.providers, { env, now: Date.now() });
  const days = chosenDays(body, state.choices);
  if (days instanceof Response) return days;
  if (!reachesFurther(account, state, days, Date.now())) return json({ error: "not_longer", message: "Only a longer history has older mail to count." }, 400);
  const refused = cannotLoad(account, deps);
  if (refused) return refused;
  if (state.fixed) return json({ error: "history_fixed" }, 409);
  const revision = await revisionOf(engine, account, days);
  if (mailCounts.get(account.id)?.revision !== revision && !(deps.countLimiter ?? countLimiter).allow(account.id)) return json({ error: "rate_limited" }, 429);
  const job = countMail(account, days, revision, deps.kek()!, deps);
  const r = await Promise.race([job.done, new Promise<null>((resolve) => { setTimeout(resolve, COUNT_WAIT_MS, null).unref(); })]);
  if (r === null) return json({ ok: true, done: false, threads: job.threads });
  if (mailCounts.get(account.id) === job) mailCounts.delete(account.id);
  if ("error" in r) {
    if (job.stop.signal.aborted) return json({ error: "count_replaced" }, 409);
    if (r.error instanceof ReauthRequiredError) return json({ error: "not_connected", message: `${isGmail(account) ? "Google" : "Microsoft"} refused the account's access; reconnect it.` }, 409);
    console.error("[connector-history] mail count failed:", r.error instanceof Error ? r.error.name : "error");
    return json({ error: "provider_unavailable" }, 502);
  }
  // How long the account's own daily limits spread it over; null when a limit of 0 stops it.
  const { item_cap_daily: cap, spend_cap_usd_daily: spend } = account;
  // The account's first listing has a daily limit of its own (backfill.ts).
  const streams = isGmail(account) ? [GMAIL_STREAM] : outlookFolders(account).map(outlookMailStream);
  const marked = (key: string, stream: string) => backfillStreams(account.config, key)[stream] !== undefined;
  const first = streams.some((s) => !marked(BACKFILL_DONE_KEY, s) && (marked(BACKFILL_STARTED_KEY, s) || state.reached === null));
  const items = first ? Math.min(cap, backfillLimits(env).perDay) : cap;
  const daysAtLimits = items > 0 && spend > 0 ? Math.max(1, Math.ceil(r.count.threads / items), Math.ceil(r.count.est_embed_usd / spend)) : null;
  // Without the revision nothing can be started: the numbers of a listing that was cut off are not the whole.
  return json({ ok: true, done: true, ...(r.count.truncated ? {} : { revision }), ...r.count, days_at_limits: daysAtLimits });
}

export async function saveHistory(account: ConnectorAccount, deps: PickerDeps, body: Record<string, unknown> | null, by: AccountActor): Promise<Response> {
  const w = historyWindow(account, deps.providers);
  if (w === null) return json(NO_HISTORY, 400);
  const env = deps.env ?? process.env;
  const at = { env, now: Date.now() };
  return deps.storage.engine().transaction(async (tx) => {
    const before = await by.lock(tx);
    if (before === null) return json({ error: "account_not_found" }, 404);
    const state = await historyState(tx, before, w, deps.providers, at);
    const days = chosenDays(body, state.choices);
    if (days instanceof Response) return days;
    const longer = reachesFurther(before, state, days, at.now);
    const keep = state.keep_days;
    let kept: number | null = null;
    if (longer) {
      const refused = cannotLoad(before, deps);
      if (refused) return refused;
      if (state.fixed) return json({ error: "history_fixed" }, 409);
      if (typeof body?.revision !== "string") return json({ error: "revision is required" }, 400);
      if (!by.fresh) return json({ error: "reauth_required" }, 403);
    }
    // Made from settings someone changed since, a longer choice could undo theirs and a shorter one cut it.
    if (body?.revision !== undefined && body.revision !== await revisionOf(tx, before, longer && countsMail(before) ? days : null)) {
      return json({ error: "account_changed" }, 409);
    }
    if (longer) {
      if (keep !== null && keep < days) {
        if (body?.keep_days !== days) return json({ error: "keep_too_short", keep_days: keep }, 409);
        kept = days;
      }
      await beforeLonger(tx, before, at);
    }
    await setAccountConfig(tx, account.id, historyPatch(before, days, kept, at.now));
    await by.audit(tx, { since: state.since, days, keep_days: { from: keep, to: kept ?? keep } });
    return json({ ok: true, days, keep_days: kept ?? keep });
  });
}
