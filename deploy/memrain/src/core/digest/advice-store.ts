/**
 * The morning advice as stored: its reader's switch and language
 * (digest_advice_prefs), the day's advice (digest_advice, migration 269), what
 * earlier advice has taught, and the advice as a digest may show it now.
 *
 * The stored text is a model's words about its person's own promises. It is
 * shown only while every loop it rests on is one they may still read (the
 * same fences as the digest's own lists), and an item only while its loop is
 * open and not put off (a line about a meeting: while none has ended or been
 * put off); so a page deleted, a folder closed or a promise
 * answered after it was written takes the line away.
 */
import type { Engine } from "../engine/interface.ts";
import { actorFor, isPostponed, type Actor } from "../telegram/actions.ts";
import { runWithIsolation } from "../member-isolation.ts";
import { closedPageSlugs } from "../owner-only.ts";
import { andSourceScope } from "../source-scope.ts";
import { modelReadablePageSql } from "../model-read-opt-out.ts";
import { addDays } from "../daemons/cron.ts";
import { loopsById, notDiaryPageSql, postponedSql, type OpenLoopRow } from "../loops/store.ts";
import { adviceFeatureOn, adviceWantedSql, recipientKey } from "./daemon.ts";

/** Advice rows are kept this long. */
export const ADVICE_KEEP_DAYS = 60;
/** A promise named on this many days of the last ADVICE_REST_DAYS without an answer rests until they pass. */
export const ADVICE_MAX_DAYS = 5;
export const ADVICE_REST_DAYS = 30;

export interface AdviceItem {
  do: string;
  why: string;
  minutes: number | null;
  /** The loops it rests on; the digest's buttons act on the first. */
  ids: number[];
}
export interface AdvicePrep {
  /** The meeting's thread reference. */
  event: string;
  text: string;
  ids: number[];
}
export interface AdvicePrefs { wanted: boolean; language: string | null }

/** A language an advice may be written in: a two-letter code. */
export const isAdviceLanguage = (v: unknown): v is string => typeof v === "string" && /^[a-z]{2}$/.test(v);

export async function advicePrefs(engine: Pick<Engine, "query">, recipient: string): Promise<AdvicePrefs> {
  // scope: operator-only this one person's own switch
  const r = await engine.query<{ wanted: boolean; language: string | null }>(
    `SELECT ${adviceWantedSql("$1::text")} AS wanted, (SELECT language FROM digest_advice_prefs WHERE recipient = $1::text) AS language`, [recipient]);
  return { wanted: r.rows[0]?.wanted === true, language: r.rows[0]?.language ?? null };
}

export async function setAdvicePrefs(engine: Pick<Engine, "query">, recipient: string, prefs: AdvicePrefs): Promise<void> {
  await engine.query(
    `INSERT INTO digest_advice_prefs (recipient, wanted, language) VALUES ($1, $2, $3)
     ON CONFLICT (recipient) DO UPDATE SET wanted = EXCLUDED.wanted, language = EXCLUDED.language, updated_at = now()`,
    [recipient, prefs.wanted, prefs.language],
  );
}

interface StoredAdvice { day: string; items: AdviceItem[]; prep: AdvicePrep[] }

const parsed = (v: unknown): unknown[] => {
  const x = typeof v === "string" ? JSON.parse(v) as unknown : v;
  return Array.isArray(x) ? x : [];
};

/** The person's stored advice from day `since` to day `until`, the newest first. */
export async function storedAdvice(engine: Pick<Engine, "query">, recipient: string, since: string, until: string): Promise<StoredAdvice[]> {
  const r = await engine.query<{ day: string; items: unknown; prep: unknown }>(
    `SELECT day::text AS day, items, prep FROM digest_advice WHERE recipient = $1 AND day BETWEEN $2::date AND $3::date ORDER BY day DESC`,
    [recipient, since, until],
  );
  return r.rows.map(x => ({ day: x.day, items: parsed(x.items) as AdviceItem[], prep: parsed(x.prep) as AdvicePrep[] }));
}

export interface AdviceMemory {
  /** Named lately: on how many days since its person last kept it. */
  days: Map<number, number>;
  /** Loops merged into one their person has since ended or put off: the same piece of work, so they stay away too. */
  answered: Set<number>;
}

/** What earlier advice says about `loops`-to-come: how often each was named, and which its person has answered. */
export async function adviceMemory(engine: Pick<Engine, "query">, recipient: string, day: string): Promise<AdviceMemory> {
  const past = await storedAdvice(engine, recipient, addDays(day, -ADVICE_KEEP_DAYS), day);
  const memory: AdviceMemory = { days: new Map(), answered: new Set() };
  const mains = [...new Set(past.flatMap(a => a.items.map(i => i.ids[0]!)))];
  if (mains.length === 0) return memory;
  const r = await engine.query<{ id: number; ended: boolean; kept: string | null }>(
    // scope: upstream the loops this person's own advice named
    `SELECT l.id, (l.status = 'done' OR l.closed_by IN ('owner', 'owner_not_needed', 'muted') OR ${postponedSql("l.")}) AS ended,
            to_char(l.kept_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS kept
       FROM open_loops l WHERE l.id = ANY($1::bigint[])`,
    [mains],
  );
  const state = new Map(r.rows.map(x => [Number(x.id), x]));
  const restFrom = addDays(day, -ADVICE_REST_DAYS);
  for (const a of past) {
    for (const { ids } of a.items) {
      const main = state.get(ids[0]!);
      if (main?.ended === true) for (const id of ids.slice(1)) memory.answered.add(id);
      if (a.day < day && a.day >= restFrom && (main?.kept == null || a.day > main.kept)) for (const id of ids) memory.days.set(id, (memory.days.get(id) ?? 0) + 1);
    }
  }
  return memory;
}

/** SQL: the page `p` of a loop (NULL: it has none) exists and may be read by its person and by a model. */
export const advicePageSql = (p: string, remote: boolean): string =>
  `(${p}.slug IS NULL OR (${p}.deleted_at IS NULL AND ${modelReadablePageSql(p)}${remote ? ` AND ${notDiaryPageSql(p)}` : ""}))`;

/** Of `ids`, the loops in the person's own sources whose page they may read right now. */
async function readable(engine: Engine, actor: Actor, ids: readonly number[]): Promise<Map<number, OpenLoopRow>> {
  return runWithIsolation(actor.access.isolation, actor.access.folder, async () => {
    const rows = await loopsById(engine, actor.writeScope, ids);
    const params: unknown[] = [rows.map(l => l.id)];
    const ok = await engine.query<{ id: number }>(
      `SELECT l.id FROM open_loops l LEFT JOIN pages p ON p.slug = l.page_slug
        WHERE l.id = ANY($1::bigint[]) AND ${advicePageSql("p", actor.access.remote)}${andSourceScope("l.source_id", actor.writeScope, params)}`, params);
    const allowed = new Set(ok.rows.map(x => Number(x.id)));
    const closed = await closedPageSlugs(engine, rows.flatMap(l => (l.page_slug === null ? [] : [l.page_slug])), actor.access.remote);
    return new Map(rows.filter(l => allowed.has(l.id) && (l.page_slug === null || !closed.has(l.page_slug))).map(l => [l.id, l]));
  });
}

/** Rows past ADVICE_KEEP_DAYS: the nightly purge runs it whether or not the advice is still on. */
export async function purgeAdvice(engine: Pick<Engine, "query">): Promise<number> {
  // scope: operator-only retention of every row
  return (await engine.query(`DELETE FROM digest_advice WHERE day < current_date - ${ADVICE_KEEP_DAYS} RETURNING day`)).rows.length;
}

/** Whether a loop still waits: open and not put off, or (`aside`) set aside by Memrain and not by its person. */
const waits = (l: OpenLoopRow | undefined, aside = false): boolean =>
  l !== undefined && (l.status === "open" ? !isPostponed(l) : aside && (l.closed_by === "staleness" || l.closed_by === "not_reply_needed"));

export interface ShownAdvice {
  /** `loop`: the item's first loop, which its buttons act on. `due`: the one of its waiting loops that is due first; undefined: none has a due date. */
  items: Array<AdviceItem & { loop: OpenLoopRow; due: OpenLoopRow | undefined }>;
  /** By the meeting's thread reference. */
  prep: Map<string, string>;
  /** Loops the digest's other lists leave out: named above, or answered as part of an earlier item. */
  covered: Set<number>;
}

/** The day's advice as `memberId` (null: the owner) may see it now; null while it is switched off or there is none to show or honour. */
export async function adviceToShow(engine: Engine, memberId: string | null, day: string, env: NodeJS.ProcessEnv = process.env): Promise<ShownAdvice | null> {
  if (!adviceFeatureOn(env)) return null;
  const recipient = recipientKey(memberId);
  if (!(await advicePrefs(engine, recipient)).wanted) return null;
  const actor = await actorFor(engine, memberId);
  if (actor === null) return null;
  const { answered } = await adviceMemory(engine, recipient, day);
  const today = (await storedAdvice(engine, recipient, day, day))[0];
  const rows = await readable(engine, actor, [...new Set([...(today?.items ?? []), ...(today?.prep ?? [])].flatMap(i => i.ids))]);
  const seen = (ids: readonly number[]) => ids.length > 0 && ids.every(id => rows.has(id));
  const items = (today?.items ?? []).flatMap((i) => {
    const loop = rows.get(i.ids[0]!);
    if (!seen(i.ids) || !waits(loop)) return [];
    const due = i.ids.map(id => rows.get(id)!).filter(l => waits(l) && l.due_at !== null).sort((x, y) => x.due_at!.localeCompare(y.due_at!))[0];
    return [{ ...i, loop: loop!, due }];
  });
  return {
    items,
    prep: new Map((today?.prep ?? []).filter(p => seen(p.ids) && p.ids.every(id => waits(rows.get(id), true))).map(p => [p.event, p.text])),
    covered: new Set([...answered, ...items.flatMap(i => i.ids)]),
  };
}
