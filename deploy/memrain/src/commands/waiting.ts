/**
 * `memrain waiting [--source ID] [--type T] [--limit N] [--stale] [--json]`
 * `memrain waiting sweep [--source ID] [--json]`
 * `memrain waiting done|drop <id> [--dry-run] [--json]`
 * `memrain waiting mute|unmute sender|thread <id> [--dry-run] [--json]`
 * `memrain waiting judge --dry-run [--source ID] [--limit N] [--include-closed N] [--json]`
 * `memrain waiting extract --dry-run [--kind mail|meeting|voice|chat] [--source ID] [--limit N] [--json]`
 * `memrain waiting freshness [--dry-run] [--source ID] [--json]`
 * `memrain waiting cleanup-transactional [--dry-run] [--source ID] [--json]`
 *
 * Who is waiting for a reply from the owner, whom the owner is waiting on,
 * what the owner promised, and which invitations want an answer: the open
 * loops the loops_sweep daemon found in mail, chat and calendar connector
 * pages. No model is involved and nothing is spent, except by `judge`.
 *
 * `judge --dry-run` previews the reply judge (core/loops/reply-judge.ts): it
 * asks the model about each open loop the judge would decide on now (and,
 * with --include-closed N, about the N loops it or the owner closed last as
 * not needed), and prints per loop its verdict, reason, evidence and the
 * context pages it was shown. It writes nothing, but each question is a paid
 * model call: the total spend is printed.
 *
 * `extract --dry-run` previews the loops extractor (core/loops/extract.ts) on
 * the pages it would read now (of one kind, or of every kind, whatever the
 * switches say; --limit pages per source, 10 by default), and prints per page
 * its slug and kind, every item the model named (type, counterparty, quote,
 * due date) with why one would be dropped, and its cost. It writes nothing:
 * no loop and no record of the read, so the real run pays for it again. An
 * automated mail thread the owner never wrote in is listed as "skipped:
 * transactional" and costs nothing.
 *
 * `freshness` closes the promises and decisions read out of pages that are no
 * longer current (core/loops/freshness.ts), as the loops_sweep daemon does
 * every 30 minutes; with --dry-run it prints how many would close per type and
 * page kind, with examples, and writes nothing.
 *
 * `cleanup-transactional` closes the promises to the owner and the decisions
 * read out of automated mail before the extractor skipped such mail
 * (core/loops/transactional.ts): dropped, closed_by transactional, listed
 * under What Memrain set aside. --dry-run prints the counts per type with
 * examples and writes nothing.
 *
 * The list refuses when the newest mail, chat or calendar sync is older than
 * 24 hours (or none ever ran): a stale list that looks clean is worse than no
 * list. `--stale` shows it anyway, marked stale.
 *
 * Exit codes: 0 done; 1 refused, usage error or unknown loop.
 */
import { loadConfig } from "../core/config.ts";
import { Storage } from "../core/storage.ts";
import {
  closeLoop, isLoopType, listLoops, reopenJudgedLoop, LOOPS_MAX_SYNC_AGE_HOURS as WAITING_MAX_SYNC_AGE_HOURS, muteLoop, syncFreshness, sweepLoops, type OpenLoopRow,
} from "../core/loops/store.ts";
import { judgeReplyLoops, type JudgedLoop } from "../core/loops/reply-judge.ts";
import { judgedLoopSql } from "../core/loops/daemon.ts";
import { extractCandidateSources, extractLoops, type ExtractPreview } from "../core/loops/extract.ts";
import { EXTRACT_KINDS, isExtractKind } from "../core/loops/conversations.ts";
import { closeStaleExtracted, type FreshnessResult } from "../core/loops/freshness.ts";
import { cleanupTransactional } from "../core/loops/transactional.ts";
import { withStorage } from "./with-storage.ts";

export interface WaitingCmdOptions {
  /** undefined (list), `sweep`, `done`, `drop`, `mute`, `unmute`. */
  sub: string | undefined;
  /** `sender` or `thread` for mute/unmute. */
  target?: string;
  id?: string;
  sourceId?: string;
  type?: string;
  limit?: number;
  stale?: boolean;
  /** done/drop/mute/unmute: report what would change, write nothing. judge: required. */
  dryRun?: boolean;
  /** judge: also re-ask about this many loops closed as not needed. */
  includeClosed?: number;
  /** extract: preview one kind only. */
  kind?: string;
  json?: boolean;
  configPath?: string;
  /** An open Storage owned by the caller. */
  storage?: Storage;
  now?: () => Date;
}

const USAGE = "usage: memrain waiting [--source ID] [--type T] [--limit N] [--stale] | sweep | done|drop|reopen <id> [--dry-run] | mute|unmute sender|thread <id> [--dry-run] | judge --dry-run [--source ID] [--limit N] [--include-closed N] | extract --dry-run [--kind mail|meeting|voice|chat] [--source ID] [--limit N] | freshness [--dry-run] [--source ID] | cleanup-transactional [--dry-run] [--source ID]";

function fail(msg: string, json: boolean | undefined): number {
  if (json) console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
  else console.error(`memrain waiting: ${msg}`);
  return 1;
}

function line(l: OpenLoopRow): string {
  const due = l.due_at ? `, due ${l.due_at.slice(0, 16).replace("T", " ")}` : "";
  return `#${l.id} [${l.source_id}] ${l.summary} (since ${l.opened_at.slice(0, 10)}${due})`;
}

const FIX = "Reconnect or re-enable the account on Connected accounts in the admin panel, and check that connector_sync is enabled "
  + "(`bun run src/cli.ts daemons status`; inside the container: `docker exec deploy-memrain-1 bun run src/cli.ts daemons status`). "
  + "Pass --stale to see the list anyway.";

function parseId(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d{1,15}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 ? n : null;
}

export async function runWaiting(opts: WaitingCmdOptions): Promise<number> {
  const sub = opts.sub;
  if (sub !== undefined && !["sweep", "done", "drop", "reopen", "mute", "unmute", "judge", "extract", "freshness", "cleanup-transactional"].includes(sub)) return fail(USAGE, opts.json);
  if (sub === "judge" && !opts.dryRun) return fail("judge: only a preview is offered here: pass --dry-run (the loops_reply_judge daemon writes verdicts)", opts.json);
  if (sub === "extract" && !opts.dryRun) return fail("extract: only a preview is offered here: pass --dry-run (the loops_extract daemon writes loops)", opts.json);
  if (sub !== "extract" && opts.kind !== undefined) return fail("--kind applies to extract only", opts.json);
  if (opts.kind !== undefined && !isExtractKind(opts.kind)) return fail(`unknown --kind '${opts.kind}' (${EXTRACT_KINDS.join(", ")})`, opts.json);
  if (sub !== "judge" && opts.includeClosed !== undefined) return fail("--include-closed applies to judge only", opts.json);
  if (opts.type !== undefined && !isLoopType(opts.type)) return fail(`unknown --type '${opts.type}'`, opts.json);
  if ((sub === "mute" || sub === "unmute") && opts.target !== "sender" && opts.target !== "thread") {
    return fail(`${sub}: say what to ${sub}: sender or thread`, opts.json);
  }
  // A preview flag a subcommand would ignore must refuse, never run the write.
  if (opts.dryRun && (sub === undefined || sub === "sweep")) {
    return fail("--dry-run applies to done, drop, reopen, mute, unmute, freshness and cleanup-transactional (the sweep's freshness close: waiting freshness --dry-run)", opts.json);
  }
  const id = parseId(opts.id);
  if ((sub === "done" || sub === "drop" || sub === "reopen" || sub === "mute" || sub === "unmute") && id === null) {
    return fail(`${sub}: a loop id is required (see \`memrain waiting\`)`, opts.json);
  }
  const now = opts.now ?? (() => new Date());
  const scope = opts.sourceId !== undefined ? [opts.sourceId] : undefined;
  const storage = opts.storage ?? new Storage(loadConfig(opts.configPath));

  return withStorage(storage, async () => {
    const engine = storage.engine();
    if (sub === "sweep") {
      const sources = opts.sourceId !== undefined ? [opts.sourceId]
        // scope: operator-only the local CLI sweeps every source that has thread states
        : (await engine.query<{ source_id: string }>(`SELECT DISTINCT source_id FROM loop_threads ORDER BY source_id`)).rows.map(r => r.source_id);
      const results = [];
      for (const source of sources) results.push({ source_id: source, ...await sweepLoops(engine, source, now()) });
      if (opts.json) console.log(JSON.stringify({ ok: true, swept: results }, null, 2));
      else if (results.length === 0) console.log("no connector thread states to sweep yet");
      else for (const r of results) console.log(`${r.source_id}: ${r.threads} thread(s), ${r.opened} opened, ${r.closed} closed`);
      return 0;
    }
    if (sub === "judge") return previewJudge(engine, opts);
    if (sub === "freshness") return runFreshness(engine, opts, now());
    if (sub === "cleanup-transactional") return runCleanupTransactional(engine, opts);
    if (sub === "extract") return previewExtract(engine, opts);
    if (sub === "done" || sub === "drop") {
      const closed = await closeLoop(engine, scope, id!, sub === "done" ? "done" : "dropped", { dryRun: opts.dryRun === true });
      if (!closed) return fail(`no open loop ${id}${opts.sourceId ? ` in ${opts.sourceId}` : ""}`, opts.json);
      if (opts.json) console.log(JSON.stringify({ ok: true, ...(opts.dryRun ? { dry_run: true } : {}), loop: closed }, null, 2));
      else console.log(`${opts.dryRun ? "would close as " : ""}${sub === "done" ? "done" : "dropped"}: #${id}`);
      return 0;
    }
    if (sub === "reopen") {
      const reopened = await reopenJudgedLoop(engine, scope, id!, { dryRun: opts.dryRun === true });
      if (!reopened) return fail(`no loop ${id} closed by the reply judge or from Telegram${opts.sourceId ? ` in ${opts.sourceId}` : ""}`, opts.json);
      if (opts.json) console.log(JSON.stringify({ ok: true, ...(opts.dryRun ? { dry_run: true } : {}), loop: reopened }, null, 2));
      else console.log(`${opts.dryRun ? "would reopen" : "reopened"}: #${id}`);
      return 0;
    }
    if (sub === "mute" || sub === "unmute") {
      const r = await muteLoop(engine, scope, id!, opts.target as "sender" | "thread", sub === "mute", { dryRun: opts.dryRun === true, now: now() });
      if (!r) return fail(`no loop ${id}${opts.sourceId ? ` in ${opts.sourceId}` : ""}`, opts.json);
      if (opts.json) {
        console.log(JSON.stringify({ ok: true, ...r }, null, 2));
        return 0;
      }
      const list = (label: string, xs: number[] | undefined) => (xs && xs.length > 0 ? `; ${label}: ${xs.map(x => `#${x}`).join(" ")}` : "");
      const head = `${opts.dryRun ? `would ${sub}` : `${sub}d`} the ${r.kind} of #${id}${r.changed ? "" : " (no change)"}`;
      console.log(sub === "mute"
        ? `${head}${list(opts.dryRun ? "would close" : "closed", opts.dryRun ? r.would_close : r.closed)}`
        : `${head}${list("reopened", r.reopened)}${list("answered", r.answered)}${list("still muted", r.stayed_muted)}${list("unverifiable", r.unverifiable)}`);
      return 0;
    }

    const fresh = await syncFreshness(engine, scope, now(), WAITING_MAX_SYNC_AGE_HOURS);
    const ageHours = fresh.newest === null ? null : Math.floor((now().getTime() - Date.parse(fresh.newest)) / 3_600_000);
    const stale = ageHours === null || ageHours >= WAITING_MAX_SYNC_AGE_HOURS;
    if (stale && !opts.stale) {
      const why = fresh.newest === null
        ? "no mail, chat or calendar connector has synced yet"
        : `the newest mail, chat or calendar sync is ${ageHours} h old (${fresh.newest}); the list would be stale`;
      const accounts = fresh.stale.map(a => `  ${a.source_id} (${a.provider}): ${a.status}, last clean sync ${a.last_success_at ?? "never"}`);
      if (opts.json) {
        console.log(JSON.stringify({ ok: false, error: why, stale_accounts: fresh.stale, fix: FIX }, null, 2));
      } else {
        console.error(`memrain waiting: ${why}.`);
        for (const a of accounts) console.error(a);
        console.error(FIX);
      }
      return 1;
    }
    const loops = await listLoops(engine, scope, {
      ...(opts.type !== undefined ? { loopType: opts.type as OpenLoopRow["loop_type"] } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    });
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, stale, newest_sync: fresh.newest, stale_accounts: fresh.stale, loops }, null, 2));
      return 0;
    }
    if (stale) console.log(`(stale: the newest mail, chat or calendar sync is ${fresh.newest ?? "never"})`);
    // Another account being fresh does not make this one's loops complete.
    if (!stale && fresh.stale.length > 0) {
      console.log(`(behind: ${fresh.stale.map(a => `${a.source_id} (${a.provider}): ${a.status}`).join("; ")}; its loops may be missing)`);
    }
    if (loops.length === 0) console.log("nobody is waiting: no open loops");
    for (const l of loops) console.log(line(l));
    return 0;
  }, { owned: opts.storage === undefined });
}

function judgeLine(l: JudgedLoop): string {
  const verdict = l.verdict === null ? "no verdict" : l.verdict === "needed" ? "NEEDED" : "not needed";
  const cost = l.costUsd === null ? "" : ` $${l.costUsd.toFixed(5)}`;
  return [
    `#${l.id} ${l.loopType}${l.status === "open" ? "" : ` (${l.status})`} "${l.subject.replace(/\s+/g, " ").slice(0, 100)}"`,
    `  verdict: ${verdict}${l.reason ? ` - ${l.reason}` : ""}${cost}`,
    `  evidence: ${l.evidence || "-"}`,
    `  context: ${l.contextSlugs.length > 0 ? l.contextSlugs.join(", ") : "-"}`,
  ].join("\n");
}

/** `waiting judge --dry-run`: ask the judge about each source's loops and print its answers; nothing is written. */
async function previewJudge(engine: ReturnType<Storage["engine"]>, opts: WaitingCmdOptions): Promise<number> {
  const sources = opts.sourceId !== undefined ? [opts.sourceId]
    // scope: operator-only the local CLI previews every source that has loops the judge decides on
    : (await engine.query<{ source_id: string }>(
      `SELECT DISTINCT l.source_id FROM open_loops l
        WHERE (${judgedLoopSql("l.")}) OR (l.status = 'dropped' AND l.closed_by IN ('not_reply_needed', 'owner_not_needed'))
        ORDER BY l.source_id`)).rows.map(r => r.source_id);
  const results = [];
  let cost = 0;
  for (const source of sources) {
    const r = await judgeReplyLoops(engine, source, {
      dryRun: true,
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      ...(opts.includeClosed !== undefined ? { includeClosed: opts.includeClosed } : {}),
    });
    cost += r.costUsd ?? 0;
    results.push({ source_id: source, ...r });
  }
  if (opts.json) {
    console.log(JSON.stringify({ ok: true, dry_run: true, written: 0, cost_usd: Number(cost.toFixed(6)), sources: results }, null, 2));
    return 0;
  }
  console.log("dry run: nothing is written");
  for (const r of results) {
    console.log(`\n${r.source_id}: ${r.candidates} open to judge, ${r.kept} needed, ${r.closed} not needed, ${r.errors} without a verdict${r.stopped ? ` (stopped: ${r.stopped})` : ""}`);
    for (const l of r.loops ?? []) console.log(judgeLine(l));
  }
  console.log(`\nspent: $${cost.toFixed(5)} (model calls of this preview)`);
  return 0;
}

function extractLines(p: ExtractPreview): string {
  const cost = p.costUsd === null ? "" : ` $${p.costUsd.toFixed(5)}`;
  const head = `${p.slug} [${p.kind}] ${p.skipped ? `skipped: ${p.skipped}` : p.error ? p.error : `${p.items.length} item(s)`}${p.owner ? `, owner asked: ${p.owner.join(", ") || "nobody"}` : ""}${cost}`;
  return [head, ...p.items.map((i) => [
    `  ${i.type}${i.dropped ? ` (dropped: ${i.dropped})` : i.history ? " (set aside at once: too old)" : ""}: ${i.text.replace(/\s+/g, " ").slice(0, 160)}`,
    `    counterparty: ${i.counterparty || "-"}; due: ${i.due ?? "-"}`,
    `    quote: "${i.quote.replace(/\s+/g, " ")}"`,
  ].join("\n"))].join("\n");
}

/** `waiting extract --dry-run`: ask the extractor about the pages it would read now and print its answers; nothing is written. */
async function previewExtract(engine: ReturnType<Storage["engine"]>, opts: WaitingCmdOptions): Promise<number> {
  const kinds = opts.kind !== undefined && isExtractKind(opts.kind) ? [opts.kind] : [...EXTRACT_KINDS];
  const sources = opts.sourceId !== undefined ? [opts.sourceId] : await extractCandidateSources(engine, kinds);
  const results = [];
  let cost = 0;
  for (const source of sources) {
    const r = await extractLoops(engine, source, { dryRun: true, kinds, limit: opts.limit ?? 10 });
    cost += r.costUsd;
    results.push({ source_id: source, ...r });
  }
  if (opts.json) {
    console.log(JSON.stringify({ ok: true, dry_run: true, written: 0, cost_usd: Number(cost.toFixed(6)), sources: results }, null, 2));
    return 0;
  }
  console.log("dry run: nothing is written");
  for (const r of results) {
    console.log(`\n${r.source_id}: ${r.candidates} page(s) to read, ${r.read} read, ${r.invented} invented, ${r.misattributed} misattributed, ${r.transactional} transactional, ${r.language_unchecked} in a language the model did not vouch for, ${r.not_firm} not a firm promise, ${r.deduped} the detector's, ${r.errors} without an answer${r.stopped ? ` (stopped: ${r.stopped})` : ""}`);
    for (const p of r.pages ?? []) console.log(extractLines(p));
  }
  console.log(`\nspent: $${cost.toFixed(5)} (model calls of this preview)`);
  return 0;
}

/** `waiting freshness [--dry-run]`: close (or count) the read-out promises and decisions no longer current, per source. */
async function runFreshness(engine: ReturnType<Storage["engine"]>, opts: WaitingCmdOptions, at: Date): Promise<number> {
  const sources = opts.sourceId !== undefined ? [opts.sourceId]
    // scope: operator-only the local CLI checks every source with open loops read out of pages
    : (await engine.query<{ source_id: string }>(
      `SELECT DISTINCT source_id FROM open_loops WHERE status = 'open' AND detector = 'llm_extract' ORDER BY source_id`)).rows.map(r => r.source_id);
  const results: Array<{ source_id: string } & FreshnessResult> = [];
  for (const source of sources) {
    // The groups come from the preview; a real run then reports what it closed.
    const preview = await closeStaleExtracted(engine, source, at, { dryRun: true });
    const r = opts.dryRun ? preview : { ...await closeStaleExtracted(engine, source, at), groups: preview.groups };
    results.push({ source_id: source, ...r });
  }
  const total = results.reduce((a, r) => a + r.closed, 0);
  if (opts.json) {
    console.log(JSON.stringify({ ok: true, ...(opts.dryRun ? { dry_run: true } : {}), [opts.dryRun ? "would_close" : "closed"]: total, sources: results }, null, 2));
    return 0;
  }
  if (opts.dryRun) console.log("dry run: nothing is written");
  for (const r of results) {
    console.log(`\n${r.source_id}: ${r.closed} ${opts.dryRun ? "would close" : "closed"} as stale (older than ${r.days} days with no follow-up)`);
    for (const g of r.groups) {
      console.log(`  ${g.loop_type} [${g.kind}]: ${g.count}`);
      for (const x of g.examples) {
        console.log(`    #${x.id} ${x.summary.replace(/\s+/g, " ").slice(0, 140)} (last activity ${x.last_activity_at.slice(0, 10)}${x.due_at ? `, due ${x.due_at.slice(0, 10)}` : ""})`);
      }
    }
  }
  console.log(`\n${opts.dryRun ? "would close" : "closed"}: ${total}`);
  return 0;
}

/** `waiting cleanup-transactional [--dry-run]`: close (or count) the promises to the owner and decisions read out of automated mail. */
async function runCleanupTransactional(engine: ReturnType<Storage["engine"]>, opts: WaitingCmdOptions): Promise<number> {
  const r = await cleanupTransactional(engine, { ...(opts.sourceId !== undefined ? { sourceId: opts.sourceId } : {}), dryRun: opts.dryRun === true });
  if (opts.json) {
    console.log(JSON.stringify({ ok: true, ...(opts.dryRun ? { dry_run: true } : {}), [opts.dryRun ? "would_close" : "closed"]: r.closed, by_type: r.byType }, null, 2));
    return 0;
  }
  if (opts.dryRun) console.log("dry run: nothing is written");
  for (const g of r.byType) {
    console.log(`${g.loop_type}: ${g.count}`);
    for (const x of g.examples) console.log(`  #${x.id} [${x.source_id}] ${x.summary.replace(/\s+/g, " ").slice(0, 140)}`);
  }
  console.log(`${opts.dryRun ? "would close" : "closed"} as transactional: ${r.closed}`);
  return 0;
}
