/**
 * The open-loop store: thread states recorded by the connector sync, loops the
 * sweep concludes from them, and the owner's mutes and closes.
 *
 * One SQL text for both engines. A loop closes by changing its status, never
 * by deletion; `closed_by` is a short code (reply, muted, unmuted,
 * page_deleted, staleness (no activity for months, or for a promise read out of
 * a page no longer current: freshness.ts), expired, cancelled, transactional (a
 * promise read out of automated mail: transactional.ts), not_reply_needed: the reply
 * judge in reply-judge.ts found no reply owed; owner_not_needed and
 * owner_done: the owner said so, wherever; stored as `owner` before 2026-12-31). Every read takes a source scope (source-scope.ts): the
 * operator passes none, a caller with no grant reads nothing.
 */
import { withoutOwnText } from "../own-text.ts";
import { andFolderPage, andFolderRow, andFolderSlug } from "../folder-access.ts";
import type { Engine } from "../engine/interface.ts";
import { andSourceScope, type SourceScope } from "../source-scope.ts";
import { escapeLike } from "../links.ts";
import { modelReadablePageSql } from "../model-read-opt-out.ts";
import { judgeFailedSql, replyNeededSql, replyCheckKeySql } from "./daemon.ts";
import { handedToMemberSql, holderSql } from "../speaker-owner.ts";
import { digestTimeZone } from "../digest/daemon.ts";
import { detectCalendar, detectThread, LOOP_TYPES, type LoopSpec, type LoopSuppressions, type LoopType } from "./detect.ts";
import { isLoopSignals, mergeThreadSignals, signalsActivityAt, type LoopSignals, type ThreadLoopSignals } from "./signals.ts";
import { askablePromiseSql, closeStaleExtracted, staleCutoffs, staleLoopSql } from "./freshness.ts";
import { andNotRepeatedSql } from "./repeats.ts";
import { mailTurns, promisedSentence, sameSentence } from "./mail-attribution.ts";
import { lockLoopMutes } from "./conversations.ts";

export type LoopStatus = "open" | "done" | "dropped" | "stale";
export const LOOP_STATUSES: readonly LoopStatus[] = ["open", "done", "dropped", "stale"];

export interface OpenLoopRow {
  id: number;
  source_id: string;
  loop_type: LoopType;
  status: LoopStatus;
  kind: string;
  summary: string;
  counterparty: string | null;
  page_slug: string | null;
  due_at: string | null;
  opened_at: string;
  last_activity_at: string;
  closed_at: string | null;
  closed_by: string | null;
  /** The reply judge's verdict for the loop's current state (reply-judge.ts), or null when it has none. */
  reply_check: string | null;
  /** The judge's short reason: model output about outside text. */
  reply_check_reason: string | null;
  /** The owner postponed it to then ("Later"); null when they did not, put it back on the list, or a newer message did. */
  snoozed_until: string | null;
  /** When the answer in force was given (closed, postponed or kept); null in a list that does not read it. */
  answered_at: string | null;
}

const toIso = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? new Date(t).toISOString() : String(v);
};

/**
 * SQL: the event of thread `t` (loop_threads, may be NULL) on page `p` is a
 * date, not a time. A row stored before the signals said so is read off its
 * page, where the renderer writes an all-day event's "When:" without a time;
 * midnight UTC alone says nothing, a meeting can start then.
 */
export const allDayEventSql = (t: string, p: string): string =>
  `COALESCE((${t}.signals->>'allDay')::boolean, substring(${p}.markdown_body from '\\nWhen: ([^\\n]*)') ~ '^\\d{4}-\\d{2}-\\d{2}( to |$)', false)`;

/** Thread states with any activity this recent are swept. */
const SWEEP_WINDOW_DAYS = 17;
/** Threads one sweep query reads at a time. */
const SWEEP_BATCH_THREADS = 500;
/** An open loop with no activity for this long goes stale, so it neither lingers in the list nor keeps its thread in every sweep. */
export const LOOP_STALE_DAYS = 90;

/**
 * Remember an item's reply state once its page is stored. The row is written
 * only while the page exists in `sourceId`, and its change time moves only
 * when the state itself changed. A series' listed occurrences are stored but
 * are no such change: its connector relists them as its window rolls, though
 * the event stayed the same. Nor is `allDay`, which rows from before it existed gain on their next sync.
 */
export async function recordLoopThread(engine: Engine, input: { sourceId: string; slug: string; signals: LoopSignals }): Promise<boolean> {
  const s = input.signals;
  const r = await engine.query<{ page_slug: string }>(
    `INSERT INTO loop_threads (page_slug, source_id, kind, thread_ref, signals, last_activity_at)
     SELECT p.slug, p.source_id, $3, $4, $5::text::jsonb, $6::timestamptz FROM pages p
      WHERE p.slug = $1 AND p.source_id = $2 FOR KEY SHARE
     ON CONFLICT (page_slug) DO UPDATE SET
       kind = EXCLUDED.kind, thread_ref = EXCLUDED.thread_ref, signals = EXCLUDED.signals,
       last_activity_at = EXCLUDED.last_activity_at,
       updated_at = CASE WHEN loop_threads.signals - 'occurrences' - 'allDay' IS DISTINCT FROM EXCLUDED.signals - 'occurrences' - 'allDay' THEN NOW() ELSE loop_threads.updated_at END
     WHERE loop_threads.source_id = EXCLUDED.source_id AND loop_threads.signals IS DISTINCT FROM EXCLUDED.signals
     RETURNING page_slug`,
    [input.slug, input.sourceId, s.kind, s.threadRef, JSON.stringify(s), signalsActivityAt(s)],
  );
  return r.rows.length > 0;
}

export async function loadSuppressions(engine: Engine, sourceId: string): Promise<LoopSuppressions> {
  const r = await engine.query<{ kind: string; value_hash: string }>(
    `SELECT kind, value_hash FROM loop_suppressions WHERE source_id = $1`, [sourceId]);
  return {
    senders: new Set(r.rows.filter(x => x.kind === "sender").map(x => x.value_hash)),
    threads: new Set(r.rows.filter(x => x.kind === "thread").map(x => x.value_hash)),
  };
}

export interface SweepResult {
  threads: number;
  opened: number;
  closed: number;
}

interface ThreadRow { page_slug: string; kind: string; thread_ref: string; signals: unknown; updated_at: unknown; deleted: boolean; all_day?: boolean }

/**
 * One sweep of one source: re-judge every thread with recent activity (and
 * every thread that still has an open loop), close what stopped holding, open
 * what holds now. Threads are read in batches of whole threads, keyed by
 * thread ref, so a large source is covered in full and a conversation spread
 * over several day pages is always judged as one. Free: no model, no network.
 */
export async function sweepLoops(engine: Engine, sourceId: string, now: Date = new Date(), opts: { batchSize?: number } = {}): Promise<SweepResult> {
  const result: SweepResult = { threads: 0, opened: 0, closed: 0 };
  const batchSize = Math.max(1, Math.trunc(opts.batchSize ?? SWEEP_BATCH_THREADS));
  // A page deleted (upstream, or by the owner) takes its loops out of the list.
  result.closed += await closeWhere(engine, sourceId,
    `page_slug IN (SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NOT NULL)`, [], "dropped", "page_deleted");
  // Unanswered for months is not answered: it is stale, and says so. An RSVP
  // expires on its own when the meeting starts, however early it was sent.
  result.closed += await closeWhere(engine, sourceId, `loop_type <> 'rsvp_owed' AND GREATEST(last_activity_at, snoozed_until) < $2::timestamptz
       AND (kept_at IS NULL OR snoozed_until IS NOT NULL OR loop_type <> 'commitment_owed_by_me')`,
    [new Date(now.getTime() - LOOP_STALE_DAYS * 86_400_000).toISOString()], "stale", "staleness");
  // A promise or decision read out of a page is current for days, not months.
  result.closed += (await closeStaleExtracted(engine, sourceId, now)).closed;

  const since = new Date(now.getTime() - SWEEP_WINDOW_DAYS * 86_400_000).toISOString();
  const suppress = await loadSuppressions(engine, sourceId);
  const tz = digestTimeZone();
  let after = "";
  for (;;) {
    const refs = (await engine.query<{ thread_ref: string }>(
      `SELECT DISTINCT t.thread_ref FROM loop_threads t
        WHERE t.source_id = $1 AND t.thread_ref > $3
          AND (t.last_activity_at >= $2::timestamptz
               OR t.thread_ref IN (SELECT thread_ref FROM open_loops
                                    WHERE source_id = $1 AND status = 'open' AND detector = 'deterministic' AND thread_ref IS NOT NULL))
        ORDER BY t.thread_ref
        LIMIT ${batchSize}`,
      [sourceId, since, after],
    )).rows.map(r => r.thread_ref);
    if (refs.length === 0) break;
    after = refs.at(-1)!;
    const rows = (await engine.query<ThreadRow>(
      `SELECT t.page_slug, t.kind, t.thread_ref, t.signals, t.updated_at, (p.deleted_at IS NOT NULL) AS deleted,
              (t.kind = 'calendar' AND ${allDayEventSql("t", "p")}) AS all_day
         FROM loop_threads t JOIN pages p ON p.slug = t.page_slug
        WHERE t.source_id = $1 AND t.thread_ref = ANY($2::text[])
        ORDER BY t.thread_ref, t.last_activity_at`,
      [sourceId, refs],
    )).rows;
    await judgeThreads(engine, sourceId, rows, now, tz, suppress, result);
  }
  return result;
}

/** Whole threads of one batch: judge each and apply its verdict. */
async function judgeThreads(engine: Engine, sourceId: string, rows: readonly ThreadRow[], now: Date, tz: string, suppress: LoopSuppressions, result: SweepResult): Promise<void> {
  const groups = new Map<string, ThreadRow[]>();
  for (const row of rows) {
    if (row.deleted) continue;
    const key = `${row.kind}:${row.thread_ref}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  for (const group of groups.values()) {
    const parsed = parseThreadRows(group);
    if (parsed.length === 0) continue;
    result.threads++;
    const first = parsed[0]!;
    if (first.signals.kind === "calendar") {
      const changedAt = toIso(first.row.updated_at) ?? now.toISOString();
      const v = detectCalendar({ ...first.signals, allDay: first.row.all_day === true }, now, suppress, changedAt, tz);
      const closedBy = v.closedBy ?? "reply";
      const status: LoopStatus = closedBy === "expired" ? "stale" : closedBy === "cancelled" ? "dropped" : "done";
      result.closed += await closeThread(engine, sourceId, first.signals.threadRef, v.close, status, closedBy);
      for (const o of v.open) if (await upsertLoop(engine, sourceId, "calendar", first.signals.threadRef, first.row.page_slug, o)) result.opened++;
      continue;
    }
    const { merged, latestPage } = mergeThread(parsed);
    const v = detectThread(merged, now, suppress);
    const desired = new Set(v.open.map(o => o.loopType));
    const flipped = v.close.filter(t => !desired.has(t));
    result.closed += await closeThread(engine, sourceId, merged.threadRef, flipped.filter(t => t !== "commitment_owed_by_me"), "done", "reply");
    // A promise the owner put back is not kept by just any later mail of theirs: it leaves on a sentence that
    // settles it (extract.ts) or on the owner's own word.
    if (flipped.includes("commitment_owed_by_me")) {
      result.closed += await closeWhere(engine, sourceId, `thread_ref = $2 AND loop_type = 'commitment_owed_by_me' AND kept_at IS NULL`, [merged.threadRef], "done", "reply");
    }
    result.closed += await closeThread(engine, sourceId, merged.threadRef, v.drop ?? [], "dropped", "cancelled");
    for (const o of v.open) {
      const page = pageOf(parsed, o.evidenceAt) ?? latestPage;
      if (merged.kind === "mail" && o.loopType === "commitment_owed_by_me") {
        const promise = await readPromise(engine, sourceId, parsed.find(p => p.row.page_slug === page)!, o);
        if (promise.extracted) continue;
        if (promise.quote !== null) o.quote = promise.quote;
      }
      if (await upsertLoop(engine, sourceId, merged.kind, merged.threadRef, page, o)) result.opened++;
    }
  }
}

/** The page that holds the message sent `at`: a chat's own day, not its latest one. */
function pageOf(parsed: readonly ParsedThreadRow[], at: string): string | undefined {
  return parsed.filter(p => (p.signals as ThreadLoopSignals).messages.some(m => m.at === at)).at(-1)?.row.page_slug;
}

/**
 * The sentence a mail promise rests on, and whether the extractor already has
 * that sentence as a loop of its own: one still open, or one that ended after
 * the promise was made, whatever ended it. While the detector's own loop is
 * open it is kept up to date. Without a sentence nothing is known to match.
 */
async function readPromise(engine: Engine, sourceId: string, p: ParsedThreadRow, o: LoopSpec): Promise<{ quote: string | null; extracted: boolean }> {
  const said = Date.parse(o.evidenceAt);
  const body = (await engine.query<{ body: string | null }>(`SELECT markdown_body AS body FROM pages WHERE slug = $1 AND source_id = $2`, [p.row.page_slug, sourceId])).rows[0]?.body ?? "";
  const quote = promisedSentence(mailTurns(withoutOwnText(body), p.signals) ?? [], said);
  if (quote === null) return { quote, extracted: false };
  const rows = (await engine.query<{ detector: string; status: string; quote: string | null; closed: number | null }>(
    `SELECT detector, status, evidence->0->>'quote' AS quote, (extract(epoch FROM closed_at) * 1000)::float8 AS closed FROM open_loops
      WHERE source_id = $1 AND thread_ref = $2 AND kind = 'mail' AND loop_type = 'commitment_owed_by_me' AND detector IN ('llm_extract', 'deterministic')`,
    [sourceId, p.signals.threadRef],
  )).rows;
  const extracted = !rows.some(r => r.detector === "deterministic" && r.status === "open")
    && rows.some(r => r.detector === "llm_extract" && r.quote !== null && sameSentence(r.quote, quote) && (r.status === "open" || Number(r.closed) > said));
  return { quote, extracted };
}

type ParsedThreadRow = { row: ThreadRow; signals: LoopSignals };

function parseThreadRows(rows: readonly ThreadRow[]): ParsedThreadRow[] {
  return rows.map(r => ({ row: r, signals: typeof r.signals === "string" ? JSON.parse(r.signals) as unknown : r.signals }))
    .filter((x): x is ParsedThreadRow => isLoopSignals(x.signals));
}

/** One mail or chat conversation from all its pages: the merged signals and the page with the newest activity. */
function mergeThread(parsed: readonly ParsedThreadRow[]): { merged: ThreadLoopSignals; latestPage: string } {
  const threads = parsed.map(p => p.signals as ThreadLoopSignals);
  const merged = mergeThreadSignals(threads);
  const latestPage = parsed.reduce((a, b) => (signalsActivityAt(b.signals) > signalsActivityAt(a.signals) ? b : a)).row.page_slug;
  return { merged, latestPage };
}

async function closeWhere(engine: Engine, sourceId: string, where: string, params: unknown[], status: LoopStatus, closedBy: string): Promise<number> {
  const r = await engine.query<{ id: number }>(
    `UPDATE open_loops SET status = '${status}', closed_at = NOW(), closed_by = '${closedBy}', updated_at = NOW()
      WHERE source_id = $1 AND status = 'open' AND detector = 'deterministic' AND ${where} RETURNING id`,
    [sourceId, ...params],
  );
  return r.rows.length;
}

async function closeThread(engine: Engine, sourceId: string, threadRef: string, types: readonly LoopType[], status: LoopStatus, closedBy: string): Promise<number> {
  if (types.length === 0) return 0;
  return closeWhere(engine, sourceId, `thread_ref = $2 AND loop_type = ANY($3::text[])`, [threadRef, [...types]], status, closedBy);
}

/**
 * Open (or keep open) one loop. A loop someone closed reopens only on newer
 * activity, so a re-sync of an unchanged thread never undoes the owner's
 * "done"; a promise only on a newer promise, not on other mail in its thread.
 * The loop then stands for the new one, and its evidence keeps the ones the
 * owner or the judge ended, so the extractor does not bring them back
 * (extract.ts heldPromises). A promise the owner put back stays as it is while
 * open, whatever else is written in its thread: a newer promise waits until it
 * is closed, or for the extractor. Nothing is written for a page that is gone, or for a key muted
 * since the sweep read its suppressions (a mute closes loops concurrently).
 * A loop a mute closed is never reopened here, only by its unmute: on
 * Postgres the suppression check above can miss a mute still committing,
 * while the conflict update re-reads the row the mute closed.
 * An RSVP that expired reopens as soon as a later occurrence is listed.
 * True when the row was inserted or a closed one reopened.
 */
async function upsertLoop(engine: Engine, sourceId: string, kind: string, threadRef: string, pageSlug: string, o: LoopSpec): Promise<boolean> {
  const r = await engine.query<{ was_open: boolean | null }>(
    `WITH prev AS (SELECT status FROM open_loops WHERE source_id = $1 AND dedup_key = $2)
     INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, thread_ref, page_slug,
                             counterparty_label, counterparty_key, summary, evidence, due_at, opened_at, last_activity_at)
     SELECT $1, $2, $3, 'deterministic', $4, $5, p.slug, $6, $7, $8, $9::text::jsonb, $10::timestamptz, $11::timestamptz, $12::timestamptz
       FROM pages p WHERE p.slug = $13 AND p.source_id = $1 AND p.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM loop_suppressions s WHERE s.source_id = $1
                         AND ((s.kind = 'sender' AND s.value_hash = $7) OR (s.kind = 'thread' AND s.value_hash = $5)))
     ON CONFLICT (source_id, dedup_key) DO UPDATE SET
       opened_at = CASE WHEN open_loops.status = 'open' AND $3 <> 'commitment_owed_by_me' THEN LEAST(open_loops.opened_at, EXCLUDED.opened_at) ELSE EXCLUDED.opened_at END,
       status = 'open', page_slug = EXCLUDED.page_slug,
       counterparty_label = EXCLUDED.counterparty_label, counterparty_key = EXCLUDED.counterparty_key,
       summary = EXCLUDED.summary, due_at = EXCLUDED.due_at,
       evidence = EXCLUDED.evidence
         || CASE WHEN $3 = 'commitment_owed_by_me' AND open_loops.closed_by IN ('owner', 'owner_done', 'owner_not_needed', 'not_reply_needed')
                 THEN jsonb_build_array(COALESCE(open_loops.evidence->0, '{}'::jsonb) || jsonb_build_object('at', open_loops.opened_at, 'closed_at', open_loops.closed_at))
                 ELSE '[]'::jsonb END
         || (open_loops.evidence - 0),
       last_activity_at = GREATEST(open_loops.last_activity_at, EXCLUDED.last_activity_at),
       kept_at = CASE WHEN open_loops.status = 'open' THEN open_loops.kept_at END,
       snoozed_until = CASE WHEN open_loops.status = 'open' THEN open_loops.snoozed_until END,
       asked_at = CASE WHEN open_loops.status = 'open' THEN open_loops.asked_at END,
       closed_at = NULL, closed_by = NULL, updated_at = NOW()
     WHERE (open_loops.status = 'open' AND (open_loops.kept_at IS NULL OR $3 <> 'commitment_owed_by_me')) OR open_loops.closed_by = 'expired'
        OR (CASE WHEN $3 = 'commitment_owed_by_me' THEN EXCLUDED.opened_at ELSE EXCLUDED.last_activity_at END > open_loops.last_activity_at
           AND open_loops.status <> 'open' AND open_loops.closed_by IS DISTINCT FROM 'muted')
     RETURNING (SELECT status = 'open' FROM prev) AS was_open`,
    [
      sourceId, `${kind}:${threadRef}:${o.loopType}`, o.loopType, kind, threadRef,
      o.counterpartyLabel === null ? null : o.counterpartyLabel.slice(0, 300), o.counterpartyKey, o.summary,
      JSON.stringify([{ page_slug: pageSlug, at: o.evidenceAt, ...(o.quote ? { quote: o.quote.slice(0, 200) } : {}) }]), o.dueAt ?? null, o.openedAt, o.lastActivityAt, pageSlug,
    ],
  );
  return r.rows.length > 0 && r.rows[0]!.was_open !== true;
}

/** The stored reason of a verdict the owner gave: they reopened, kept or postponed it. */
export const REOPENED_REASON = "reopened by the owner";

/**
 * SQL: something newer ended the owner's "Later" on loop `l` (alias with its dot, or empty for open_loops). An open
 * promise's own activity does not move with its thread (upsertLoop, extract.ts), so its mail thread is asked: the
 * newest message is after their word, and not theirs or a machine's. A chat goes on about other things, so it does not count.
 */
const wokenSql = (l: string): string => {
  const o = l === "" ? "open_loops." : l;
  return `(${o}last_activity_at > ${o}kept_at OR EXISTS (SELECT 1 FROM loop_threads w
     WHERE w.source_id = ${o}source_id AND w.thread_ref = ${o}thread_ref AND w.kind = 'mail' AND w.last_activity_at > ${o}kept_at
       AND w.signals->'messages'->-1->>'mine' = 'false' AND w.signals->'messages'->-1->>'machine' = 'false'))`;
};

/** SQL column: the day the owner postponed it to; null once something newer ended that. */
const snoozedSql = (l: string): string => `CASE WHEN ${l}snoozed_until IS NOT NULL AND NOT ${wokenSql(l)} THEN ${l}snoozed_until END AS snoozed_until`;

export interface ListLoopsOptions {
  status?: LoopStatus | "all";
  loopType?: LoopType;
  limit?: number;
  /** Anybody but the owner: a promise is never left out for one on a page closed to them. */
  remote?: boolean;
  id?: number;
  /** Only to-dos with this person. */
  person?: LoopPerson;
}

/** Who a to-do is with: by the hash of an address (signals.ts counterpartyKey), or by a name in its label. */
export interface LoopPerson { keys: readonly string[]; names: readonly string[] }

/** Whether `label` holds one of the names as whole words, so that Anna is not Joanna. */
function namesPerson(label: string, names: readonly string[]): boolean {
  return names.some((n) => {
    const words = n.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
    return new RegExp(`(?<![\\p{L}\\p{N}])${words}(?![\\p{L}\\p{N}])`, "iu").test(label);
  });
}

/** The labels that name the person. Picked before the list is cut to its limit, or a to-do behind many of a namesake is lost. */
async function labelsNaming(engine: Engine, scope: SourceScope, names: readonly string[]): Promise<string[]> {
  const like = names.map((n) => `%${n.trim().split(/\s+/).map((w) => w.replace(/([\\%_])/g, "\\$1")).join("%")}%`);
  const params: unknown[] = [like];
  const r = await engine.query<{ label: string }>(
    `SELECT DISTINCT l.counterparty_label AS label FROM open_loops l WHERE l.counterparty_label ILIKE ANY($1::text[])${andSourceScope("l.source_id", scope, params)}`, params);
  return r.rows.map((row) => row.label).filter((label) => namesPerson(label, names));
}

/**
 * A loop for a caller limited to some sources, without the judge's own words:
 * they can rest on a page of a source that caller may not read. What the owner
 * or a rule left there (an undo, a stale or automated-mail close) stays.
 */
function withoutJudgeReason(loop: OpenLoopRow, scope: SourceScope): OpenLoopRow {
  const plain = loop.reply_check === null || loop.closed_by === "staleness" || loop.closed_by === "transactional"
    || loop.reply_check_reason === REOPENED_REASON || loop.reply_check_reason === "owner: not needed";
  return scope === undefined || plain ? loop : { ...loop, reply_check_reason: null };
}

/** Loops in the caller's sources, most recent activity first. */
export async function listLoops(engine: Engine, scope: SourceScope, opts: ListLoopsOptions = {}): Promise<OpenLoopRow[]> {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50), 1), 500);
  const params: unknown[] = [];
  const where: string[] = ["(l.page_slug IS NULL OR p.deleted_at IS NULL)"];
  const status = opts.status ?? "open";
  if (status !== "all") {
    params.push(status);
    where.push(`l.status = $${params.length}`);
  }
  if (opts.loopType) {
    params.push(opts.loopType);
    where.push(`l.loop_type = $${params.length}`);
  }
  if (opts.id !== undefined) where.push(`l.id = $${params.push(opts.id)}`);
  if (opts.person) {
    const labels = await labelsNaming(engine, scope, opts.person.names);
    where.push(`(l.counterparty_key = ANY($${params.push([...opts.person.keys])}::text[]) OR l.counterparty_label = ANY($${params.push(labels)}::text[]))`);
  }
  const scoped = andSourceScope("l.source_id", scope, params);
  const r = await engine.query<Record<string, unknown>>(
    `SELECT l.id, l.source_id, l.loop_type, l.status, l.kind, l.summary, l.counterparty_label, l.page_slug,
            l.due_at, l.opened_at, l.last_activity_at, l.closed_at, l.closed_by, l.reply_check, l.reply_check_reason, ${snoozedSql("l.")}
       FROM open_loops l LEFT JOIN pages p ON p.slug = l.page_slug
      WHERE ${where.join(" AND ")}${scoped}${loopFolderSql("l")}${andNotRepeatedSql("l", scope, params, opts.remote === true)}
      ORDER BY l.last_activity_at DESC, l.id DESC
      LIMIT ${limit}`,
    params,
  );
  return r.rows.map((row) => withoutJudgeReason(toLoopRow(row), scope));
}

/** SQL: loop `l` (alias with its dot) is postponed and nothing newer was written since the owner said so. */
export const postponedSql = (l: string): string =>
  // Without the null test the thread lookup would run for every open loop: NULL AND x still reads x.
  `COALESCE(${l}status = 'open' AND ${l}snoozed_until IS NOT NULL AND ${l}snoozed_until > now() AND NOT ${wokenSql(l)}, false)`;

export interface DigestLoopRow extends OpenLoopRow {
  /** `ask`: a promise nobody followed up, asked about once before it is set aside (freshness.ts). */
  section: "promise" | "waiting" | "ask";
  /** Rank within the section among rows with the same `checked`, from 1. */
  rank: number;
  /** A promise opened inside one of the reminder windows. */
  remind: boolean;
  /**
   * The reply judge found it needed for its current state, or never decides
   * on it (made by hand, or on a page no model may read), or the digest does
   * not ask for verdicts. False: not checked yet.
   */
  checked: boolean;
  /** The judge was asked about its current state and could not say. */
  judgeFailed: boolean;
  /** The digest's reader is the operator and the judge read as them, so they may see its reason. */
  judgedForReader: boolean;
  /** Its source is the digest's reader's own (for the operator also one no member holds), so what was said about it they said. */
  mine: boolean;
  /** `due_at` is a day (its UTC midnight), the same one in every time zone: the extractor's dates and all-day events. */
  dueIsDate: boolean;
}

/** SQL: page `alias` (joined, may be NULL) is not a diary page, which only its own writer reads (chat's fenceDiary). */
export const notDiaryPageSql = (alias: string): string =>
  `(${alias}.slug IS NULL OR NOT (${alias}.slug LIKE 'life/diary/%' OR lower(btrim(COALESCE(${alias}.type, ''))) IN ('diary', 'journal')))`;

/** Loop types the morning digest lists: the promises I owe, and what waits on me. */
export const DIGEST_PROMISE_TYPES: readonly LoopType[] = ["commitment_owed_by_me"];
export const DIGEST_WAITING_TYPES: readonly LoopType[] = ["unanswered_inbound", "rsvp_owed", "decision_pending"];

/**
 * One page of the morning digest's open loops in the caller's sources, under
 * the same page and folder rules as listLoops: per section the ranks after
 * `offset` up to `cap` more (promises oldest first; what waits on me by its
 * due time, then oldest first), and on the first page also every promise
 * opened inside one of `remindWindows` (`[from, to)` ISO instants) wherever
 * it ranks. The caller drops what its reader may not see and reads further
 * pages while a section is full, so hidden rows never push visible ones out.
 * `excludeDiary` leaves out loops on diary pages. With `judged` (the reply
 * judge is switched on) a loop is `checked` only with a `needed` verdict for
 * its current state; checked and unchecked rows rank apart, so unchecked ones
 * never push listed ones off a page. One query per page.
 *
 * Left out: what the owner postponed (postponedSql), and a promise read out of
 * a page that names nobody and has no due date, unless the owner kept it. With
 * `ask` (needs `reader`) a promise no longer current is not a promise of the
 * day: it is in the section `ask` when it is the reader's own, worth asking
 * about and not asked before `ask.since`, and left out otherwise.
 */
export async function digestLoops(
  engine: Engine, scope: SourceScope,
  opts: {
    cap: number; offset?: number; remindWindows: ReadonlyArray<readonly [string, string]>; excludeDiary?: boolean; judged?: boolean;
    /**
     * Whose digest it is: a promise read out of a conversation (a meeting, chat or voice note) is that source's
     * person's own, so it is listed only to the member holding its source, or to the owner for a source no member
     * holds (or the owner's own). Unset: no such test.
     */
    reader?: { member: string | null; ownerMember: string | null };
    /** `now` of the digest, and the start of its day: a promise asked about earlier that day is asked in every copy of it. */
    ask?: { now: Date; since: string };
    /** Only the promises the lists leave out: read out of a text that names no person and no date. */
    unnamed?: boolean;
  },
): Promise<DigestLoopRow[]> {
  const cap = Math.max(1, Math.trunc(opts.cap));
  const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
  const params: unknown[] = [[...DIGEST_PROMISE_TYPES, ...DIGEST_WAITING_TYPES], [...DIGEST_PROMISE_TYPES], offset, offset + cap];
  const remind = opts.remindWindows.map(([from, to]) => {
    params.push(from, to);
    return `(l.opened_at >= $${params.length - 1}::timestamptz AND l.opened_at < $${params.length}::timestamptz)`;
  });
  // A loop the judge never decides on (made by hand, or on a page no model may read) is listed as before.
  const own = (() => {
    if (!opts.reader) return "";
    const conversation = `NOT (l.detector = 'llm_extract' AND l.kind <> 'mail')`;
    if (opts.reader.member !== null) {
      params.push(opts.reader.member);
      return ` AND (${conversation} OR ${holderSql("l.source_id")} = $${params.length})`;
    }
    params.push(opts.reader.ownerMember);
    const unheld = `(${holderSql("l.source_id")} IS NULL AND NOT ${handedToMemberSql("l.source_id", `$${params.length}`)})`;
    return ` AND (${conversation} OR ${unheld} OR ${holderSql("l.source_id")} = $${params.length})`;
  })();
  const checked = opts.judged
    ? `(l.detector = 'manual' OR p.slug IS NULL OR NOT ${modelReadablePageSql("p")} OR ${replyNeededSql("l.")})`
    : "true";
  // The judge reads as the member holding the loop's source, else as the owner (judge-context.ts judgeReaderFor). Any
  // other reader gets no reason at all: it can rest on a page that reader can no longer see.
  const mine = opts.reader ? ownSourceSql("l.source_id", opts.reader, params) : "true";
  const judgedForReader = opts.reader?.member === null ? mine : "false";
  const { stale, askHere } = (() => {
    if (!opts.ask || !opts.reader) return { stale: "false", askHere: "false" };
    const cutoffs = staleCutoffs(opts.ask.now);
    params.push(cutoffs.activity, cutoffs.due, opts.ask.now.toISOString(), opts.ask.since);
    const [activity, due, now, since] = [3, 2, 1, 0].map((back) => `$${params.length - back}`);
    const old = `COALESCE(l.loop_type = ANY($2::text[]) AND ${staleLoopSql("l.", activity!, due!)}, false)`;
    return { stale: old, askHere: `(${mine} AND ${askablePromiseSql("l.", now!)} AND (l.asked_at IS NULL OR l.asked_at >= ${since}::timestamptz))` };
  })();
  const r = await queryWithoutJit<Record<string, unknown>>(engine,
    `SELECT * FROM (
       SELECT y.*, row_number() OVER (PARTITION BY y.section, y.checked ORDER BY y.due_at ASC NULLS LAST, y.opened_at ASC, y.id ASC) AS rn
         FROM (
       SELECT l.id, l.source_id, l.loop_type, l.status, l.kind, l.summary, l.counterparty_label, l.page_slug,
              l.due_at, l.opened_at, l.last_activity_at, l.closed_at, l.closed_by, l.reply_check, l.reply_check_reason, ${snoozedSql("l.")},
              CASE WHEN ${stale} THEN 'ask' WHEN l.loop_type = ANY($2::text[]) THEN 'promise' ELSE 'waiting' END AS section,
              COALESCE(${checked}, false) AS checked, ${judgeFailedSql("l.")} AS judge_failed, ${judgedForReader} AS judged_for_reader, ${mine} AS mine,
              (l.due_at IS NOT NULL AND (l.detector = 'llm_extract' OR (l.kind = 'calendar' AND ${allDayEventSql("t", "p")}))) AS due_is_date,
              (l.loop_type = ANY($2::text[]) AND ${remind.length > 0 ? `(${remind.join(" OR ")})` : "false"}) AS remind
         FROM open_loops l LEFT JOIN pages p ON p.slug = l.page_slug LEFT JOIN loop_threads t ON t.page_slug = l.page_slug
        WHERE l.status = 'open' AND l.loop_type = ANY($1::text[]) AND (l.page_slug IS NULL OR p.deleted_at IS NULL)
          AND NOT ${postponedSql("l.")} AND (NOT ${stale} OR ${askHere})
          AND ${opts.unnamed ? "" : "NOT "}(l.loop_type = 'commitment_owed_by_me' AND l.detector = 'llm_extract' AND l.counterparty_label IS NULL AND l.due_at IS NULL AND l.kept_at IS NULL)${opts.excludeDiary ? ` AND ${notDiaryPageSql("p")}` : ""}${andSourceScope("l.source_id", scope, params)}${own}${andFolderSlug("l.source_id", "l.page_slug")}${andFolderPage("l.page_slug")}${andFolderRow("fact", "l.fact_id")}${andNotRepeatedSql("l", scope, params, opts.excludeDiary === true, undefined, (k) => ` AND ${k}.loop_type = ANY($1::text[])`)}
         ) y
     ) x
     WHERE (x.rn > $3 AND x.rn <= $4) OR (x.remind AND $3 = 0)
     ORDER BY x.section, x.rn
     LIMIT ${4 * cap + 200}`,
    params,
  );
  return r.rows.map(row => ({
    ...toLoopRow(row),
    section: row["section"] === "promise" || row["section"] === "ask" ? row["section"] : "waiting",
    rank: Number(row["rn"]),
    remind: row["remind"] === true,
    checked: row["checked"] === true,
    judgeFailed: row["judge_failed"] === true,
    judgedForReader: row["judged_for_reader"] === true,
    mine: row["mine"] === true,
    dueIsDate: row["due_is_date"] === true,
  }));
}

/** A loop on a page, or drawn from a fact, follows that page's and fact's folder rules (core/folder-access.ts). */
export function loopFolderSql(alias: string): string {
  return `${andFolderSlug(`${alias}.source_id`, `${alias}.page_slug`)}${andFolderPage(`${alias}.page_slug`)}${andFolderRow("fact", `${alias}.fact_id`)}`;
}

/** SQL, to append to a WHERE over loops `l`: the page it came from is not deleted. No list shows such a loop, so an old button must not change it either. */
const pageThereSql = (l: string): string =>
  // scope: upstream `l` is a loop the caller may change; of its page only whether it is deleted is asked
  ` AND NOT EXISTS (SELECT 1 FROM pages lp WHERE lp.slug = ${l}.page_slug AND lp.deleted_at IS NOT NULL)`;

/** SQL: when the answer in force on a loop (table alias with its dot, or empty) was given. */
const answeredSql = (l: string): string => `CASE WHEN ${l}status = 'open' THEN ${l}kept_at ELSE ${l}closed_at END`;

const loopColumns = (l: string): string =>
  `${["id", "source_id", "loop_type", "status", "kind", "summary", "counterparty_label", "page_slug", "due_at", "opened_at", "last_activity_at", "closed_at", "closed_by", "reply_check", "reply_check_reason"].map((c) => l + c).join(", ")}, ${snoozedSql(l)}, ${answeredSql(l)} AS answered_at`;
const LOOP_COLUMNS = loopColumns("");

function toLoopRow(row: Record<string, unknown>): OpenLoopRow {
  return {
    id: Number(row["id"]),
    source_id: String(row["source_id"]),
    loop_type: row["loop_type"] as LoopType,
    status: row["status"] as LoopStatus,
    kind: String(row["kind"]),
    summary: String(row["summary"]),
    counterparty: (row["counterparty_label"] as string | null) ?? null,
    page_slug: (row["page_slug"] as string | null) ?? null,
    due_at: toIso(row["due_at"]),
    opened_at: toIso(row["opened_at"])!,
    last_activity_at: toIso(row["last_activity_at"])!,
    closed_at: toIso(row["closed_at"]),
    closed_by: row["closed_by"] === "owner" ? (row["status"] === "done" ? "owner_done" : "owner_not_needed") : (row["closed_by"] as string | null) ?? null,
    reply_check: (row["reply_check"] as string | null | undefined) ?? null,
    reply_check_reason: (row["reply_check_reason"] as string | null | undefined) ?? null,
    snoozed_until: toIso(row["snoozed_until"]),
    answered_at: toIso(row["answered_at"]),
  };
}

/**
 * SQL: why loop `a` (alias with its dot, or empty) was closed. Closes from an
 * app or the command line used to be stored as `owner`, whatever the answer
 * was; the status tells which, here as in toLoopRow.
 */
const closeReasonSql = (a: string): string =>
  `CASE WHEN ${a}closed_by = 'owner' THEN CASE ${a}status WHEN 'done' THEN 'owner_done' ELSE 'owner_not_needed' END ELSE ${a}closed_by END`;

/**
 * Closes a reopen undoes: the reply judge's, the owner's own, a later message that settled a promise or decision (llm_resolved),
 * and for one read out of a page the freshness close (staleness) and the
 * automated-mail cleanup (transactional).
 */
export const REOPENABLE_CLOSES: readonly string[] = ["not_reply_needed", "owner_not_needed", "owner_done", "staleness", "transactional", "llm_resolved"];

/** SQL: a closed loop (table alias with its dot, or empty) a reopen may undo; a staleness close only of a read-out loop. */
const reopenableSql = (a: string, closesParam: string): string =>
  `${a}status IN ('dropped', 'done', 'stale') AND ${closeReasonSql(a)} = ANY(${closesParam}::text[])
   AND (${a}closed_by NOT IN ('staleness', 'transactional') OR ${a}detector = 'llm_extract')`;

/**
 * The owner puts back a loop the reply judge closed (closed_by
 * `not_reply_needed`), the owner closed (`owner_not_needed`,
 * `owner_done`), or that was set aside as no longer current, as automated mail
 * or as settled (`llm_resolved`; `staleness` and `transactional` for read-out loops only). It reopens with
 * the verdict `needed` stored for its current state, so the judge leaves it
 * alone until a newer message in the thread makes it a new question, and with
 * kept_at, so the freshness close leaves it alone until a newer revision.
 * An open loop they postponed (snoozeLoop) is back on the list at once.
 * Null when no such loop is in scope; a loop closed any other way is not
 * touched. `answer`: an Undo's, the answered_at it was offered for; one answered
 * again since stays as it is, and so does any for null. A dry run writes nothing.
 */
export async function reopenJudgedLoop(engine: Engine, scope: SourceScope, id: number, opts: { dryRun?: boolean; answer?: string | null } = {}): Promise<OpenLoopRow | null> {
  const params: unknown[] = [id, [...REOPENABLE_CLOSES]];
  const where = `WHERE id = $1 AND ((${reopenableSql("", "$2")}) OR (status = 'open' AND snoozed_until > now()))${andSourceScope("source_id", scope, params)}${loopFolderSql("open_loops")}${pageThereSql("open_loops")}${
    // As exact as answered_at is handed out.
    opts.answer === undefined ? "" : ` AND date_trunc('milliseconds', ${answeredSql("")}) <= $${params.push(opts.answer)}::text::timestamptz`}`;
  const r = await engine.query<Record<string, unknown>>(
    // scope: upstream `where` carries andSourceScope
    opts.dryRun
      ? `SELECT ${LOOP_COLUMNS} FROM open_loops ${where}`
      : `UPDATE open_loops SET status = 'open', closed_at = NULL, closed_by = NULL, kept_at = NOW(), snoozed_until = NULL, asked_at = NULL,
                reply_check = 'needed', reply_check_key = ${replyCheckKeySql("")}, reply_check_reason = '${REOPENED_REASON}',
                reply_checked_at = NOW(), updated_at = NOW()
          ${where} RETURNING ${LOOP_COLUMNS}`,
    params,
  );
  return r.rows[0] ? withoutJudgeReason(toLoopRow(r.rows[0]), scope) : null;
}

/**
 * The owner closes a loop (done or dropped). Null when no open loop with that
 * id is in scope. A dry run returns the loop as it is and writes nothing.
 * A drop stores no verdict on the reply, unlike ownerCloseLoop: an app drops a
 * loop for any reason, and the reply judge would read it as "no reply needed".
 */
export async function closeLoop(engine: Engine, scope: SourceScope, id: number, status: "done" | "dropped", opts: { dryRun?: boolean } = {}): Promise<OpenLoopRow | null> {
  const params: unknown[] = [id];
  const where = `WHERE id = $1 AND status = 'open'${andSourceScope("source_id", scope, params)}${loopFolderSql("open_loops")}${pageThereSql("open_loops")}`;
  params.push(status);
  const r = await engine.query<Record<string, unknown>>(
    // scope: upstream `where` carries andSourceScope
    opts.dryRun
      ? `SELECT ${LOOP_COLUMNS} FROM open_loops ${where}`
      : `UPDATE open_loops SET status = $${params.length}, closed_at = NOW(), closed_by = '${status === "done" ? "owner_done" : "owner_not_needed"}', updated_at = NOW()
          ${where} RETURNING ${LOOP_COLUMNS}`,
    opts.dryRun ? params.slice(0, -1) : params,
  );
  return r.rows[0] ? withoutJudgeReason(toLoopRow(r.rows[0]), scope) : null;
}

/**
 * The owner closes an open loop from the digest or a list of promises. `not_needed`: dropped with
 * closed_by `owner_not_needed` and the stored verdict `not_needed` (the reply
 * judge reads it as the owner's word on that thread); `done`: done with
 * closed_by `owner_done`. Both reopen through reopenJudgedLoop. Null when no
 * open loop with that id is in scope (closed meanwhile, or not the caller's).
 */
export async function ownerCloseLoop(engine: Engine, scope: SourceScope, id: number, action: "not_needed" | "done"): Promise<OpenLoopRow | null> {
  const params: unknown[] = [id];
  const where = `WHERE id = $1 AND status = 'open'${andSourceScope("source_id", scope, params)}${loopFolderSql("open_loops")}${pageThereSql("open_loops")}`;
  const set = action === "not_needed"
    ? `status = 'dropped', closed_by = 'owner_not_needed', reply_check = 'not_needed', reply_check_key = ${replyCheckKeySql("")},
       reply_check_reason = 'owner: not needed', reply_checked_at = NOW()`
    : `status = 'done', closed_by = 'owner_done'`;
  const r = await engine.query<Record<string, unknown>>(
    // scope: upstream `where` carries andSourceScope
    `UPDATE open_loops SET ${set}, closed_at = NOW(), updated_at = NOW() ${where} RETURNING ${LOOP_COLUMNS}`,
    params,
  );
  return r.rows[0] ? toLoopRow(r.rows[0]) : null;
}

/** The longest "Later". */
export const SNOOZE_MAX_DAYS = 365;

/**
 * The owner keeps an open loop: with `until`, out of the digest till then
 * ("Later"), else on the list ("still open"). As a reopen it stores the verdict
 * `needed` and kept_at, so neither the judge nor the freshness close takes it
 * away; a newer message in its thread makes it a new question and shows it
 * early (wokenSql), and what settles it (a reply, a sentence that says so) still closes
 * it. Null when no open loop with that id is in scope, or it is postponed and
 * `unlessPostponed`. A dry run writes nothing.
 */
export async function snoozeLoop(engine: Engine, scope: SourceScope, id: number, until: Date | null, opts: { dryRun?: boolean; unlessPostponed?: boolean } = {}): Promise<OpenLoopRow | null> {
  const params: unknown[] = [id];
  const where = `WHERE id = $1 AND status = 'open'${opts.unlessPostponed ? ` AND NOT ${postponedSql("")}` : ""}${andSourceScope("source_id", scope, params)}${loopFolderSql("open_loops")}${pageThereSql("open_loops")}`;
  if (!opts.dryRun) params.push(until === null ? null : until.toISOString());
  const r = await engine.query<Record<string, unknown>>(
    // scope: upstream `where` carries andSourceScope
    opts.dryRun
      ? `SELECT ${LOOP_COLUMNS} FROM open_loops ${where}`
      : `UPDATE open_loops SET snoozed_until = $${params.length}::timestamptz, kept_at = NOW(), asked_at = NULL,
                reply_check = 'needed', reply_check_key = ${replyCheckKeySql("")}, reply_check_reason = '${REOPENED_REASON}',
                reply_checked_at = NOW(), updated_at = NOW()
          ${where} RETURNING ${LOOP_COLUMNS}`,
    params,
  );
  return r.rows[0] ? withoutJudgeReason(toLoopRow(r.rows[0]), scope) : null;
}

/** The stored reason of a promise the morning advice put back on the list. */
export const ADVISED_REASON = "brought up again by the morning advice";

/** SQL: closed loop `l` (alias with its dot, or empty) is one the morning advice may bring back: Memrain set it aside, not its person. */
export const adviceReopensSql = (l: string): string =>
  `(${l}status IN ('stale', 'dropped') AND ${l}detector = 'llm_extract' AND ${l}closed_by IN ('staleness', 'not_reply_needed'))`;

/**
 * The morning advice tells its person to do this one today (core/digest/advice.ts).
 * A promise or decision set aside as old or by the reply judge is open again,
 * with the verdict `needed` for its current state, so the judge leaves it alone.
 * asked_at counts the days until the freshness close takes it away, unless the
 * advice names it again; kept_at stays, since its person said nothing. Null when
 * it is neither open (and not postponed) nor closed that way, or out of scope.
 */
export async function reopenForAdvice(engine: Engine, scope: SourceScope, id: number): Promise<OpenLoopRow | null> {
  const params: unknown[] = [id];
  const shut = (value: string, column: string) => `${column} = CASE WHEN status <> 'open' THEN ${value} ELSE ${column} END`;
  const r = await engine.query<Record<string, unknown>>(
    `UPDATE open_loops SET status = 'open', closed_at = NULL, closed_by = NULL, asked_at = NOW(), updated_at = NOW(),
            ${shut("'needed'", "reply_check")}, ${shut(replyCheckKeySql(""), "reply_check_key")},
            ${shut(`'${ADVISED_REASON}'`, "reply_check_reason")}, ${shut("NOW()", "reply_checked_at")}
      WHERE id = $1 AND ((status = 'open' AND NOT ${postponedSql("")}) OR ${adviceReopensSql("")})${andSourceScope("source_id", scope, params)}${loopFolderSql("open_loops")}${pageThereSql("open_loops")}
      RETURNING ${LOOP_COLUMNS}`,
    params,
  );
  return r.rows[0] ? toLoopRow(r.rows[0]) : null;
}

/**
 * SQL: `source` is the reader's own: for the owner one nobody else holds or was
 * handed. Adds one parameter to `params`.
 */
export function ownSourceSql(source: string, reader: { member: string | null; ownerMember: string | null }, params: unknown[]): string {
  params.push(reader.member ?? reader.ownerMember);
  const holder = holderSql(source);
  const unheld = reader.member === null ? `(${holder} IS NULL AND NOT ${handedToMemberSql(source, `$${params.length}`)}) OR ` : "";
  return `COALESCE(${unheld}${holder} = $${params.length}::text, false)`;
}

/**
 * Record that a delivered digest asked about these promises; the days until they are set aside count from here. One its
 * person answered (kept or put off) while the message was on its way is not marked.
 */
export async function markAsked(engine: Pick<Engine, "query">, ids: readonly number[]): Promise<void> {
  if (ids.length === 0) return;
  // scope: upstream the ids are the ones the reader's own digest just listed (digestLoops)
  await engine.query(`UPDATE open_loops SET asked_at = NOW() WHERE id = ANY($1::bigint[]) AND status = 'open' AND asked_at IS NULL
      AND CASE WHEN snoozed_until IS NOT NULL THEN snoozed_until <= NOW() ELSE kept_at IS NULL OR kept_at < last_activity_at END`, [[...ids]]);
}

export interface PagedLoopRow extends OpenLoopRow {
  /** The keyset position after this row: the exact time its list is ordered by (microseconds, UTC) and its id. */
  cursor: string;
}

/** `t` is a time as answers and cursors carry it, on a day there is: Date reads 31 February on into March, Postgres refuses it. */
export const isInstant = (t: string): boolean =>
  /^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.(?:\d{3}){1,2}Z$/.test(t) && !Number.isNaN(Date.parse(t)) && new Date(t).toISOString().slice(0, 19) === t.slice(0, 19);

/** A list cursor: `<time ISO, microseconds>_<id>`. */
const LOOP_CURSOR_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)_([1-9]\d{0,14})$/;

/** False for anything the set-aside lists did not write. */
export const isLoopCursor = (cursor: string): boolean => isInstant(LOOP_CURSOR_RE.exec(cursor)?.[1] ?? "");

/** SQL: the cursor of a row of `l` in a list ordered by the time `at`, then id. */
const cursorSql = (at: string): string => `to_char(${at} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '_' || l.id AS cursor`;

/** SQL, to append to a WHERE: the rows of `l` past `cursor` in a list ordered by the time `at`, then id. */
function pastCursorSql(at: string, op: "<" | ">", cursor: string | null | undefined, params: unknown[]): string {
  const m = cursor ? LOOP_CURSOR_RE.exec(cursor) : null;
  if (!m) return "";
  params.push(m[1], Number(m[2]));
  // `::text` first: a bare timestamptz parameter goes through the driver's Date on Postgres and loses the microseconds.
  return ` AND (${at}, l.id) ${op} ($${params.length - 1}::text::timestamptz, $${params.length}::bigint)`;
}

/** The loops postponed in scope and under the folder rules, the next one back first, `limit` at a time after `cursor`; no diary pages with `excludeDiary`. */
export async function postponedLoops(
  engine: Engine, scope: SourceScope, opts: { limit: number; cursor?: string | null; ids?: readonly number[]; excludeDiary?: boolean },
): Promise<PagedLoopRow[]> {
  const params: unknown[] = [];
  const after = pastCursorSql("l.snoozed_until", ">", opts.cursor, params);
  let only = "";
  if (opts.ids !== undefined) {
    params.push([...opts.ids]);
    only = ` AND l.id = ANY($${params.length}::bigint[])`;
  }
  const r = await engine.query<Record<string, unknown>>(
    `SELECT ${loopColumns("l.")}, ${cursorSql("l.snoozed_until")}
       FROM open_loops l LEFT JOIN pages p ON p.slug = l.page_slug
      WHERE ${postponedSql("l.")} AND (l.page_slug IS NULL OR p.deleted_at IS NULL)${after}${only}${opts.excludeDiary ? ` AND ${notDiaryPageSql("p")}` : ""}${andSourceScope("l.source_id", scope, params)}${andFolderSlug("l.source_id", "l.page_slug")}${andFolderPage("l.page_slug")}${andFolderRow("fact", "l.fact_id")}
      ORDER BY l.snoozed_until, l.id
      LIMIT ${Math.min(Math.max(Math.trunc(opts.limit), 1), 200)}`,
    params,
  );
  return r.rows.map((row) => ({ ...toLoopRow(row), cursor: String(row["cursor"]) }));
}

/** The parts of the page of promises, as the morning digest divides them; `ask` is its "Still open?". */
export type PromiseSection = "owe" | "owed" | "waiting" | "ask";
export const PROMISE_SECTIONS: readonly PromiseSection[] = ["owe", "owed", "waiting", "ask"];

export interface PromiseRow extends PagedLoopRow {
  /** Since when it counts: a conversation can be read long after it was said (content.ts saidAt). */
  since: string;
  /** As in DigestLoopRow. */
  dueIsDate: boolean;
}

/** A cursor of openPromises: `<due, or none>_<since>_<id>_<when the first page was read>`, times as in LOOP_CURSOR_RE, the last with milliseconds. */
const PROMISE_CURSOR_RE = /^(none|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)_(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)_([1-9]\d{0,14})_(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/;

export interface PromiseCursor { due: string | null; since: string; id: number; asOf: Date }
/** Null for anything openPromises did not write. */
export function parsePromiseCursor(cursor: string): PromiseCursor | null {
  const m = PROMISE_CURSOR_RE.exec(cursor);
  if (!m || [m[1]!, m[2]!, m[4]!].some((t) => t !== "none" && !isInstant(t))) return null;
  return { due: m[1] === "none" ? null : m[1]!, since: m[2]!, id: Number(m[3]), asOf: new Date(m[4]!) };
}

/** Bounds of a time, each optional: at or after `from`, before `to` (ISO instants). */
export interface TimeBounds { from?: string; to?: string }

/** One read whose SQL Postgres would compile for longer than it runs. Inside a caller's transaction it runs as it is: the setting would outlive it there. */
async function queryWithoutJit<T>(engine: Engine, sql: string, params: unknown[]): Promise<{ rows: T[] }> {
  if (engine.kind !== "postgres" || engine.root !== undefined) return engine.query<T>(sql, params);
  return engine.transaction(async (tx) => {
    await tx.exec("SET LOCAL jit = off");
    return tx.query<T>(sql, params);
  });
}

/**
 * One person's open promises of one section, the one due first leads, then the oldest; `limit` at a time after
 * `cursor`. `now` is when the first page was read, for every page (PromiseCursor.asOf): what counts as old, and so the
 * order, goes by it. Whether one is still open and may be read is asked anew. The digest's rules (digestLoops) without its limits: nothing is left out for naming nobody, for having been
 * asked about, or for the reply judge not having read it yet. `scope` is the person's write scope; `reader` keeps to
 * what is their own in it. `due`: "none", or the bounds of the due day (`days`: UTC midnights, for a due date without a
 * time) with the same bounds as instants in the reader's zone (`times`).
 */
export async function openPromises(
  engine: Engine, scope: SourceScope,
  opts: {
    section: PromiseSection; limit: number; cursor?: string | null; now: Date; excludeDiary?: boolean;
    reader: { member: string | null; ownerMember: string | null };
    kinds?: readonly string[]; words?: readonly string[]; since?: TimeBounds; due?: "none" | { days: TimeBounds; times: TimeBounds };
  },
): Promise<PromiseRow[]> {
  const cutoffs = staleCutoffs(opts.now);
  const params: unknown[] = [cutoffs.activity, cutoffs.due];
  const push = (v: unknown): string => `$${params.push(v)}`;
  const ofType = (l: string, types: readonly string[]) => `${l}.loop_type IN (${types.map((t) => `'${t}'`).join(", ")})`;
  const types = opts.section === "owed" ? ["commitment_owed_to_me"] : opts.section === "waiting" ? DIGEST_WAITING_TYPES : ["commitment_owed_by_me"];
  const stale = `COALESCE(${staleLoopSql("l.", "$1", "$2")}, false)`;
  const since = `CASE WHEN l.loop_type LIKE 'commitment%' AND (l.kind <> 'mail' OR ${stale}) THEN l.last_activity_at ELSE l.opened_at END`;
  const dueIsDate = `(l.due_at IS NOT NULL AND (l.detector = 'llm_extract' OR (l.kind = 'calendar' AND ${allDayEventSql("t", "p")})))`;
  const within = (at: string, b: TimeBounds): string =>
    ["true", ...(b.from === undefined ? [] : [`${at} >= ${push(b.from)}::text::timestamptz`]), ...(b.to === undefined ? [] : [`${at} < ${push(b.to)}::text::timestamptz`])].join(" AND ");
  const where = [ofType("l", types)];
  if (opts.section === "owe" || opts.section === "ask") where.push(`${opts.section === "ask" ? "" : "NOT "}${stale}`);
  if (opts.kinds !== undefined) where.push(`l.kind = ANY(${push([...opts.kinds])}::text[])`);
  for (const w of opts.words ?? []) {
    const like = push(`%${escapeLike(w)}%`);
    where.push(`(l.summary ILIKE ${like} OR l.counterparty_label ILIKE ${like})`);
  }
  if (opts.since) where.push(within(since, opts.since));
  if (opts.due === "none") where.push("l.due_at IS NULL");
  else if (opts.due) where.push(`l.due_at IS NOT NULL AND CASE WHEN ${dueIsDate} THEN ${within("l.due_at", opts.due.days)} ELSE ${within("l.due_at", opts.due.times)} END`);
  const after = opts.cursor ? parsePromiseCursor(opts.cursor) : null;
  if (after) {
    // `::text` as in pastCursorSql.
    where.push(`(COALESCE(l.due_at, 'infinity'), ${since}, l.id) > (${push(after.due ?? "infinity")}::text::timestamptz, ${push(after.since)}::text::timestamptz, ${push(after.id)}::bigint)`);
  }
  const text = (at: string) => `to_char(${at} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
  const r = await queryWithoutJit<Record<string, unknown>>(engine,
    `SELECT ${loopColumns("l.")}, ${since} AS since, ${dueIsDate} AS due_is_date,
            COALESCE(${text("l.due_at")}, 'none') || '_' || ${text(since)} || '_' || l.id AS cursor
       FROM open_loops l LEFT JOIN pages p ON p.slug = l.page_slug LEFT JOIN loop_threads t ON t.page_slug = l.page_slug
      WHERE l.status = 'open' AND ${where.join(" AND ")} AND NOT ${postponedSql("l.")} AND ${ownSourceSql("l.source_id", opts.reader, params)}
        AND (l.page_slug IS NULL OR p.deleted_at IS NULL)${opts.excludeDiary ? ` AND ${notDiaryPageSql("p")}` : ""}${andSourceScope("l.source_id", scope, params)}${loopFolderSql("l")}${
    andNotRepeatedSql("l", scope, params, opts.excludeDiary === true, undefined, (k) => ` AND ${ofType(k, types)} AND ${ownSourceSql(`${k}.source_id`, opts.reader, params)}`)}
      ORDER BY COALESCE(l.due_at, 'infinity'), ${since}, l.id
      LIMIT ${Math.min(Math.max(Math.trunc(opts.limit), 1), 200)}`,
    params,
  );
  return r.rows.map((row) => ({ ...toLoopRow(row), since: toIso(row["since"])!, dueIsDate: row["due_is_date"] === true, cursor: `${String(row["cursor"])}_${opts.now.toISOString()}` }));
}

/** Loops by id in scope (and the folder rules), whatever their state; for telling "closed already" from "not yours". */
export async function loopsById(engine: Engine, scope: SourceScope, ids: readonly number[]): Promise<OpenLoopRow[]> {
  if (ids.length === 0) return [];
  const params: unknown[] = [[...ids]];
  const r = await engine.query<Record<string, unknown>>(
    `SELECT ${LOOP_COLUMNS} FROM open_loops WHERE id = ANY($1::bigint[])${andSourceScope("source_id", scope, params)}${loopFolderSql("open_loops")}${pageThereSql("open_loops")}`,
    params,
  );
  return r.rows.map(toLoopRow);
}

/**
 * Loops closed one of the ways a reopen undoes (`closedBy`, a subset of
 * REOPENABLE_CLOSES) in scope and under the folder rules, most recently
 * closed first, `limit` at a time after `cursor` (keyset on closed_at, id).
 * `ids` narrows to those loops; `excludeDiary` leaves out loops on diary
 * pages, as the digest does for a reader who is not the owner.
 */
export async function closedLoops(
  engine: Engine, scope: SourceScope,
  opts: { closedBy: readonly string[]; limit: number; cursor?: string | null; ids?: readonly number[]; excludeDiary?: boolean },
): Promise<PagedLoopRow[]> {
  const closedBy = opts.closedBy.filter((c) => REOPENABLE_CLOSES.includes(c));
  if (closedBy.length === 0) return [];
  const limit = Math.min(Math.max(Math.trunc(opts.limit), 1), 200);
  const params: unknown[] = [closedBy];
  const after = pastCursorSql("l.closed_at", "<", opts.cursor, params);
  let only = "";
  if (opts.ids !== undefined) {
    params.push([...opts.ids]);
    only = ` AND l.id = ANY($${params.length}::bigint[])`;
  }
  const r = await engine.query<Record<string, unknown>>(
    `SELECT l.id, l.source_id, l.loop_type, l.status, l.kind, l.summary, l.counterparty_label, l.page_slug,
            l.due_at, l.opened_at, l.last_activity_at, l.closed_at, l.closed_by, l.reply_check, l.reply_check_reason, ${snoozedSql("l.")},
            ${cursorSql("l.closed_at")}
       FROM open_loops l LEFT JOIN pages p ON p.slug = l.page_slug
      WHERE ${reopenableSql("l.", "$1")} AND l.closed_at IS NOT NULL
        AND (l.page_slug IS NULL OR p.deleted_at IS NULL)${after}${only}${opts.excludeDiary ? ` AND ${notDiaryPageSql("p")}` : ""}${andSourceScope("l.source_id", scope, params)}${andFolderSlug("l.source_id", "l.page_slug")}${andFolderPage("l.page_slug")}${andFolderRow("fact", "l.fact_id")}
      ORDER BY l.closed_at DESC, l.id DESC
      LIMIT ${limit}`,
    params,
  );
  return r.rows.map((row) => ({ ...toLoopRow(row), cursor: String(row["cursor"]) }));
}

export type MuteKind = "sender" | "thread";

export interface MuteResult {
  source_id: string;
  kind: MuteKind;
  /** The suppression row was added (mute) or removed (unmute); on a dry run, would be. */
  changed: boolean;
  dry_run?: true;
  /** Mute: the reply-owed loops it closed (`would_close` on a dry run). */
  closed?: number[];
  would_close?: number[];
  /** Unmute: what became of each loop the mute had closed. */
  reopened?: number[];
  answered?: number[];
  stayed_muted?: number[];
  unverifiable?: number[];
}

interface MutedLoopRow { id: number; kind: string; thread_ref: string | null; counterparty_key: string | null }

type Recheck =
  | { outcome: "reopened"; page: string; spec: LoopSpec | undefined }
  /** `owedTo`: the reply is now owed to another muted sender, whose unmute brings it back. */
  | { outcome: "stayed_muted"; page?: string; owedTo?: LoopSpec }
  | { outcome: "answered" | "unverifiable" };

/**
 * Mute or unmute the sender or the thread of a loop, in its own source.
 *
 * A mute stops new loops opening for that key and closes its open reply-owed
 * (unanswered_inbound) loops as dropped with closed_by `muted`; other loop
 * types keep their state. An unmute re-judges each loop the mute closed from
 * the stored reply state, with the same live-page and merged-thread rules as
 * the sweep: answered since the mute closes it as done/reply, otherwise it
 * reopens. A loop another mute still covers stays closed, re-keyed to the
 * muted sender it is now owed to; one whose thread has no live page left
 * cannot be re-judged and stays closed (`unmuted`). Loops
 * the owner closed are never touched. Each change runs in one transaction,
 * serialized per source, so the suppression and the loops never disagree.
 */
export async function muteLoop(
  engine: Engine, scope: SourceScope, id: number, kind: MuteKind, mute: boolean,
  opts: { dryRun?: boolean; now?: Date } = {},
): Promise<MuteResult | null> {
  const readLoop = async (e: Engine) => {
    const params: unknown[] = [id];
    return (await e.query<{ source_id: string; counterparty_key: string | null; thread_ref: string | null }>(
      `SELECT source_id, counterparty_key, thread_ref FROM open_loops WHERE id = $1${andSourceScope("source_id", scope, params)}${loopFolderSql("open_loops")}`,
      params,
    )).rows[0];
  };
  const run = async (tx: Engine, row: { source_id: string; counterparty_key: string | null; thread_ref: string | null }): Promise<MuteResult> => {
    const value = kind === "sender" ? row.counterparty_key : row.thread_ref;
    if (value === null) {
      return { source_id: row.source_id, kind, changed: false, ...(mute
        ? opts.dryRun ? { would_close: [] } : { closed: [] }
        : { reopened: [], answered: [], stayed_muted: [], unverifiable: [] }) };
    }
    return mute
      ? applyMute(tx, row.source_id, kind, value, opts.dryRun === true)
      : applyUnmute(tx, row.source_id, kind, value, opts.now ?? new Date(), opts.dryRun === true);
  };
  const first = await readLoop(engine);
  if (!first) return null;
  if (opts.dryRun) return { ...await run(engine, first), dry_run: true };
  return engine.transaction(async (tx) => {
    await lockLoopMutes(tx, first.source_id);
    // Read the key again under the lock: an unmute that held it may have re-keyed the loop.
    const row = await readLoop(tx);
    return row ? run(tx, row) : null;
  });
}

const muteColumn = (kind: MuteKind) => (kind === "sender" ? "counterparty_key" : "thread_ref");
const ids = (rows: ReadonlyArray<{ id: unknown }>) => rows.map(x => Number(x.id)).sort((a, b) => a - b);

async function applyMute(tx: Engine, sourceId: string, kind: MuteKind, value: string, dryRun: boolean): Promise<MuteResult> {
  const covered = `source_id = $1 AND status = 'open' AND loop_type = 'unanswered_inbound' AND ${muteColumn(kind)} = $2`;
  if (dryRun) {
    const present = await tx.query(`SELECT 1 FROM loop_suppressions WHERE source_id = $1 AND kind = $2 AND value_hash = $3`, [sourceId, kind, value]);
    // scope: upstream `covered` pins source_id to the loop's own source
    const would = await tx.query<{ id: number }>(`SELECT id FROM open_loops WHERE ${covered}`, [sourceId, value]);
    return { source_id: sourceId, kind, changed: present.rows.length === 0, would_close: ids(would.rows) };
  }
  const added = await tx.query(`INSERT INTO loop_suppressions (source_id, kind, value_hash) VALUES ($1, $2, $3)
                                ON CONFLICT DO NOTHING RETURNING value_hash`, [sourceId, kind, value]);
  const closed = await tx.query<{ id: number }>(
    `UPDATE open_loops SET status = 'dropped', closed_at = NOW(), closed_by = 'muted', updated_at = NOW() WHERE ${covered} RETURNING id`,
    [sourceId, value],
  );
  return { source_id: sourceId, kind, changed: added.rows.length > 0, closed: ids(closed.rows) };
}

async function applyUnmute(tx: Engine, sourceId: string, kind: MuteKind, value: string, now: Date, dryRun: boolean): Promise<MuteResult> {
  const removed = await tx.query(
    dryRun
      ? `SELECT value_hash FROM loop_suppressions WHERE source_id = $1 AND kind = $2 AND value_hash = $3`
      : `DELETE FROM loop_suppressions WHERE source_id = $1 AND kind = $2 AND value_hash = $3 RETURNING value_hash`,
    [sourceId, kind, value],
  );
  const left = await loadSuppressions(tx, sourceId);
  const suppress: LoopSuppressions = kind === "sender"
    ? { senders: new Set([...left.senders].filter(v => v !== value)), threads: left.threads }
    : { senders: left.senders, threads: new Set([...left.threads].filter(v => v !== value)) };
  const muted = await tx.query<MutedLoopRow>(
    `SELECT id, kind, thread_ref, counterparty_key FROM open_loops
      WHERE source_id = $1 AND status = 'dropped' AND closed_by = 'muted' AND loop_type = 'unanswered_inbound' AND ${muteColumn(kind)} = $2
      ORDER BY id`,
    [sourceId, value],
  );
  const result: MuteResult = { source_id: sourceId, kind, changed: removed.rows.length > 0, reopened: [], answered: [], stayed_muted: [], unverifiable: [] };
  for (const loop of muted.rows) {
    const check = await recheckMutedLoop(tx, sourceId, loop, now, suppress);
    result[check.outcome]!.push(Number(loop.id));
    if (!dryRun) await settleMutedLoop(tx, Number(loop.id), check);
  }
  return result;
}

/** Re-judge one mute-closed loop from its thread's stored reply state, on its live pages only. */
async function recheckMutedLoop(tx: Engine, sourceId: string, loop: MutedLoopRow, now: Date, suppress: LoopSuppressions): Promise<Recheck> {
  if ((loop.thread_ref !== null && suppress.threads.has(loop.thread_ref))
    || (loop.counterparty_key !== null && suppress.senders.has(loop.counterparty_key))) return { outcome: "stayed_muted" };
  if (loop.thread_ref === null) return { outcome: "unverifiable" };
  const rows = (await tx.query<ThreadRow>(
    `SELECT t.page_slug, t.kind, t.thread_ref, t.signals, t.updated_at, (p.deleted_at IS NOT NULL) AS deleted
       FROM loop_threads t JOIN pages p ON p.slug = t.page_slug
      WHERE t.source_id = $1 AND t.kind = $2 AND t.thread_ref = $3
      ORDER BY t.last_activity_at`,
    [sourceId, loop.kind, loop.thread_ref],
  )).rows;
  const parsed = parseThreadRows(rows.filter(r => !r.deleted)).filter(p => p.signals.kind !== "calendar");
  if (parsed.length === 0) return { outcome: "unverifiable" };
  const { merged, latestPage } = mergeThread(parsed);
  const v = detectThread(merged, now, suppress);
  const spec = v.open.find(o => o.loopType === "unanswered_inbound");
  // Only a reply of mine closes it, as in the sweep: grace, the open window
  // and list rules withhold a new loop but never fabricate an answer.
  if (!spec && v.close.includes("unanswered_inbound")) return { outcome: "answered" };
  if (!spec) {
    // Withheld only by a mute: someone else, still muted, wrote last.
    const owedTo = detectThread(merged, now, { senders: new Set(), threads: new Set() }).open.find(o => o.loopType === "unanswered_inbound");
    if (owedTo?.counterpartyKey && suppress.senders.has(owedTo.counterpartyKey)) return { outcome: "stayed_muted", page: pageOf(parsed, owedTo.evidenceAt) ?? latestPage, owedTo };
  }
  return { outcome: "reopened", page: (spec && pageOf(parsed, spec.evidenceAt)) ?? latestPage, spec };
}

async function settleMutedLoop(tx: Engine, id: number, check: Recheck): Promise<void> {
  const guard = `WHERE id = $1 AND status = 'dropped' AND closed_by = 'muted'`;
  if (check.outcome === "stayed_muted") {
    if (check.owedTo) await setLoopCounterparty(tx, id, guard, check.page!, check.owedTo);
    return;
  }
  if (check.outcome !== "reopened") {
    if (check.outcome === "unverifiable") {
      await tx.query(`UPDATE open_loops SET closed_by = 'unmuted', updated_at = NOW() ${guard}`, [id]);
    } else if (check.outcome === "answered") {
      await tx.query(`UPDATE open_loops SET status = 'done', closed_at = NOW(), closed_by = 'reply', updated_at = NOW() ${guard}`, [id]);
    }
    return;
  }
  if (check.spec) await setLoopCounterparty(tx, id, guard, check.page, check.spec);
  await tx.query(`UPDATE open_loops SET status = 'open', closed_at = NULL, closed_by = NULL, page_slug = $2, updated_at = NOW() ${guard}`, [id, check.page]);
}

/** Point a mute-closed loop at whom and what it is owed now, as the sweep's upsert would. */
async function setLoopCounterparty(tx: Engine, id: number, guard: string, page: string, o: LoopSpec): Promise<void> {
  await tx.query(
    `UPDATE open_loops SET page_slug = $2, counterparty_label = $3, counterparty_key = $4, summary = $5, evidence = $6::text::jsonb,
            last_activity_at = GREATEST(last_activity_at, $7::timestamptz), updated_at = NOW() ${guard}`,
    [id, page, o.counterpartyLabel === null ? null : o.counterpartyLabel.slice(0, 300), o.counterpartyKey, o.summary,
      JSON.stringify([{ page_slug: page, at: o.evidenceAt }]), o.lastActivityAt],
  );
}

/** A loop list is stale when no mail, chat or calendar account synced cleanly for this long. */
export const LOOPS_MAX_SYNC_AGE_HOURS = 24;

/** Source kinds whose connector pages carry reply state. */
export const LOOP_SOURCE_KINDS: readonly string[] = ["mailbox", "chat", "calendar"];

export interface SyncFreshness {
  /** Newest clean sync among enabled mail, chat and calendar accounts; null when none ever synced. */
  newest: string | null;
  accounts: number;
  /** Accounts whose last clean sync is older than the limit (or never happened). */
  stale: Array<{ source_id: string; provider: string; status: string; last_success_at: string | null }>;
}

export async function syncFreshness(engine: Engine, scope: SourceScope, now: Date, maxAgeHours: number): Promise<SyncFreshness> {
  const params: unknown[] = [[...LOOP_SOURCE_KINDS]];
  const r = await engine.query<{ source_id: string; provider: string; status: string; last_success_at: unknown }>(
    `SELECT a.source_id, a.provider, a.status, a.last_success_at
       FROM connector_accounts a JOIN sources s ON s.id = a.source_id
      WHERE a.enabled AND s.kind = ANY($1::text[])${andSourceScope("a.source_id", scope, params)}
      ORDER BY a.source_id, a.provider`,
    params,
  );
  const limit = now.getTime() - maxAgeHours * 3_600_000;
  const rows = r.rows.map(x => ({ ...x, last_success_at: toIso(x.last_success_at) }));
  const times = rows.map(x => x.last_success_at).filter((t): t is string => t !== null).sort();
  return {
    newest: times.at(-1) ?? null,
    accounts: rows.length,
    stale: rows.filter(x => x.last_success_at === null || Date.parse(x.last_success_at) < limit),
  };
}

export function isLoopType(value: unknown): value is LoopType {
  return typeof value === "string" && (LOOP_TYPES as readonly string[]).includes(value);
}
