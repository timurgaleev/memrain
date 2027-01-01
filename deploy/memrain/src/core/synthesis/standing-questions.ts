/**
 * Saved questions: one list, and one page per question (migrations 237, 294).
 *
 * The night answers them (auto-think.ts) and rewrites the page of each,
 * synthesis/<question>, when what it reads changed. A question belongs to one
 * person: the owner (no member id), or a member, whose question is answered
 * from what they may read and saved in their own source. A pinned answer is
 * kept as it is: its question is not asked and its page is not rewritten until
 * it is unpinned. A question is named by the slug of its page, so a question
 * deep synthesis made from a topic title can be pinned too.
 */
import { createHash } from "node:crypto";
import type { Engine } from "../engine/interface.ts";
import { QUIET_SQL } from "../night-at-update.ts";
import type { Storage } from "../storage.ts";
import { askAgain, questionMeaning, rememberEvidence } from "./answer-evidence.ts";
import { slugInSource } from "./over-sources.ts";
import type { ThinkResult } from "./think.ts";
import { keepsStandingPage, persistThinkSynthesis, standingSynthesisSlug } from "./think-persist.ts";

/** As many as one person saves. */
export const MAX_SAVED_QUESTIONS = 20;

/** Whose list it is. A member's answers are saved in `source`, their own. */
export type QuestionsOf = { member: null } | { member: string; source: string };
const OWNER: QuestionsOf = { member: null };

export interface StandingQuestion {
  slug: string;
  question: string;
  pinned: boolean;
  /** Whether an answer page exists for it. */
  answered: boolean;
  /** A person deleted the answer: the question is not asked again. */
  removed: boolean;
  /** When its answer was written. */
  answered_at: string | null;
  /** Not asked since the update that gave the questions their own step, until the person wants it (night-at-update.ts). */
  quiet: boolean;
}

export class StandingQuestionError extends Error {}
class QuestionListFull extends StandingQuestionError {}

function clean(question: string): string {
  const q = question.replace(/\s+/g, " ").trim();
  if (q.length === 0 || q.length > 500) throw new StandingQuestionError("a saved question is 1 to 500 characters");
  if (!/[\p{L}\p{N}]/u.test(q)) throw new StandingQuestionError("a saved question needs letters or digits");
  return q;
}

/**
 * The names a question's page may have: the plain one, and one of its own for
 * a question whose plain name says nothing (no Latin letters in it) or is taken
 * by another question or another person.
 */
function namesOf(question: string, of: QuestionsOf): { plain: string; own: string } {
  const base = standingSynthesisSlug(question);
  const plain = base === "synthesis/untitled" ? "synthesis/q" : base;
  const own = `${plain}-${createHash("sha256").update(JSON.stringify([of.member, questionMeaning(question)])).digest("hex").slice(0, 8)}`;
  const inSource = (slug: string) => of.member === null ? slug : slugInSource(slug, of.source);
  return { plain: inSource(plain === "synthesis/q" ? own : plain), own: inSource(own) };
}

/** The listed question that asks this in any spelling, or null. */
async function find(engine: Pick<Engine, "query">, question: string, of: QuestionsOf): Promise<string | null> {
  const { plain, own } = namesOf(question, of);
  const r = await engine.query<{ slug: string; question: string }>(
    `SELECT slug, question FROM standing_questions WHERE slug = ANY($1::text[]) AND member_id IS NOT DISTINCT FROM $2`, [[plain, own], of.member]);
  return r.rows.find((x) => questionMeaning(x.question) === questionMeaning(question))?.slug ?? null;
}

const SHOWN = `q.slug, q.question, q.pinned, COALESCE(p.slug IS NOT NULL AND p.deleted_at IS NULL, false) AS answered,
  COALESCE(p.deleted_at IS NOT NULL, false) AS removed, CASE WHEN p.deleted_at IS NULL THEN COALESCE(e.answered_at, p.updated_at) END AS answered_at,
  ${QUIET_SQL} AS quiet
  FROM standing_questions q LEFT JOIN pages p ON p.slug = q.slug LEFT JOIN answer_evidence e ON e.slug = q.slug`;
const shown = (r: StandingQuestion): StandingQuestion => ({ ...r, answered_at: r.answered_at === null ? null : new Date(r.answered_at).toISOString() });

export async function listStandingQuestions(engine: Pick<Engine, "query">, of: QuestionsOf = OWNER): Promise<StandingQuestion[]> {
  // scope: upstream one person's own questions, and whether the page of each is there
  const r = await engine.query<StandingQuestion>(`SELECT ${SHOWN} WHERE q.member_id IS NOT DISTINCT FROM $1 ORDER BY q.created_at, q.slug`, [of.member]);
  return r.rows.map(shown);
}

async function one(engine: Pick<Engine, "query">, slug: string): Promise<StandingQuestion> {
  // scope: upstream one person's own question, just written by its name
  return shown((await engine.query<StandingQuestion>(`SELECT ${SHOWN} WHERE q.slug = $1`, [slug])).rows[0]!);
}

/** Saves a question; one that is listed already stays one. */
export async function addStandingQuestion(engine: Engine, question: string, of: QuestionsOf = OWNER): Promise<StandingQuestion> {
  const q = clean(question);
  return engine.transaction(async (tx) => one(tx, await put(tx, q, of)));
}

/** One change of a person's list at a time, so the question found is the one changed: a name can pass to another question. */
const lockList = (tx: Pick<Engine, "query">, of: QuestionsOf) => tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`memrain:standing:of:${of.member ?? ""}`]);

async function put(tx: Engine, q: string, of: QuestionsOf): Promise<string> {
  await lockList(tx, of);
  const listed = await find(tx, q, of);
  if (listed !== null) {
    await tx.query(`UPDATE standing_questions SET question = $2, asked_at = NULLIF(asked_at, 'infinity'), updated_at = clock_timestamp()
      WHERE slug = $1 AND (question <> $2 OR asked_at = 'infinity')`, [listed, q]);
    return listed;
  }
  const n = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM standing_questions WHERE member_id IS NOT DISTINCT FROM $1`, [of.member]);
  if (Number(n.rows[0]?.n ?? 0) >= MAX_SAVED_QUESTIONS) {
    throw new QuestionListFull(`you have ${MAX_SAVED_QUESTIONS} saved questions, the most there can be; remove one first`);
  }
  const { plain, own } = namesOf(q, of);
  // A page left at the plain name is this question's only when it answers it: it is headed by its question, cut at 200.
  // scope: upstream whether an answer page of another question has the name
  const left = (await tx.query<{ title: string | null }>(`SELECT title FROM pages WHERE slug = $1`, [plain])).rows[0];
  const another = left !== undefined && questionMeaning(left.title ?? "") !== questionMeaning(q.slice(0, 200));
  for (const slug of another ? [own] : [plain, own]) {
    const r = await tx.query(`INSERT INTO standing_questions (slug, question, member_id, created_at) VALUES ($1, $2, $3, clock_timestamp()) ON CONFLICT (slug) DO NOTHING RETURNING slug`, [slug, q, of.member]);
    if (r.rows.length > 0) return slug;
  }
  throw new StandingQuestionError("this question cannot be saved; write it in other words");
}

/** False when it is not on the list. Its page stays. */
export async function removeStandingQuestion(engine: Engine, question: string, of: QuestionsOf = OWNER): Promise<boolean> {
  const q = clean(question);
  return engine.transaction(async (tx) => {
    await lockList(tx, of);
    const slug = await find(tx, q, of);
    if (slug === null) return false;
    await lockStandingSlug(tx, slug);
    return (await tx.query(`DELETE FROM standing_questions WHERE slug = $1 RETURNING slug`, [slug])).rows.length > 0;
  });
}

/** The next night asks it again, changed or not. Asks nothing now. Null when it is not on the list. */
export async function refreshStandingQuestion(engine: Engine, question: string, of: QuestionsOf = OWNER): Promise<StandingQuestion | null> {
  const q = clean(question);
  return engine.transaction(async (tx) => {
    await lockList(tx, of);
    const slug = await find(tx, q, of);
    if (slug === null) return null;
    await lockStandingSlug(tx, slug);
    await askAgain(tx, slug);
    const r = await tx.query(`UPDATE standing_questions SET asked_at = NULL, updated_at = clock_timestamp() WHERE slug = $1 RETURNING slug`, [slug]);
    return r.rows.length > 0 ? one(tx, slug) : null;
  });
}

/** The answer is not saved: its question was pinned, removed, or asked anew while it ran. */
export class StandingAnswerPinned extends Error {}

/** The lock a change of a question and the save of its answer both take, so neither lands inside the other. */
async function lockStandingSlug(tx: Pick<Engine, "query">, slug: string): Promise<void> {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`memrain:standing:${slug}`]);
}

/**
 * For the answer save's own transaction (think-persist withinWrite): under the
 * pin lock, refuses when the owner pinned this answer, so a pin is either
 * before the save (nothing written) or after it (the saved answer is pinned).
 */
export async function refuseIfPinned(tx: Pick<Engine, "query">, slug: string): Promise<void> {
  await lockStandingSlug(tx, slug);
  const r = await tx.query(`SELECT 1 FROM standing_questions WHERE slug = $1 AND pinned`, [slug]);
  if (r.rows.length > 0) throw new StandingAnswerPinned(`${slug} is pinned`);
}

/** Pins (or unpins) the answer of a question; pinning one that is not listed adds it, unless `listedOnly`. */
export async function pinStandingAnswer(engine: Engine, question: string, pinned: boolean, of: QuestionsOf = OWNER, listedOnly = false): Promise<StandingQuestion | null> {
  const q = clean(question);
  return engine.transaction(async (tx) => {
    await lockList(tx, of);
    const slug = pinned && !listedOnly ? await put(tx, q, of) : await find(tx, q, of);
    if (slug === null) return null;
    await lockStandingSlug(tx, slug);
    await tx.query(`UPDATE standing_questions SET pinned = $2, asked_at = CASE WHEN $2 THEN asked_at ELSE NULLIF(asked_at, 'infinity') END, updated_at = clock_timestamp() WHERE slug = $1`, [slug, pinned]);
    return one(tx, slug);
  });
}

/** Of these questions' slugs, the ones whose answers the owner pinned. */
export async function pinnedStandingSlugs(engine: Engine, slugs: readonly string[]): Promise<Set<string>> {
  if (slugs.length === 0) return new Set();
  const r = await engine.query<{ slug: string }>(`SELECT slug FROM standing_questions WHERE pinned AND slug = ANY($1::text[])`, [[...slugs]]);
  return new Set(r.rows.map((x) => x.slug));
}

/** Of these names, the ones that are somebody's saved question. */
export async function savedQuestionSlugs(engine: Engine, slugs: readonly string[]): Promise<Set<string>> {
  const r = await engine.query<{ slug: string }>(`SELECT slug FROM standing_questions WHERE slug = ANY($1::text[])`, [[...slugs]]);
  return new Set(r.rows.map((x) => x.slug));
}

/**
 * The questions to look at tonight: one of each person's before a second of
 * anyone's, and the person who waited longest first. A question looked at
 * within `cooldownHours` waits.
 */
export async function dueQuestions(engine: Engine, cooldownHours: number, limit: number): Promise<DueQuestion[]> {
  return (await engine.query<DueQuestion>(
    `SELECT slug, question, member_id AS member, revision FROM (
       SELECT slug, question, member_id, asked_at, created_at, waits, updated_at::text AS revision,
              row_number() OVER (PARTITION BY member_id, waits ORDER BY asked_at NULLS FIRST, created_at, slug) AS turn,
              max(asked_at) OVER (PARTITION BY member_id) AS served
         FROM (SELECT slug, question, member_id, NULLIF(asked_at, 'infinity') AS asked_at, created_at, updated_at, pinned OR ${QUIET_SQL} AS waits FROM standing_questions q) q) q
      WHERE NOT waits AND (asked_at IS NULL OR asked_at <= now() - make_interval(secs => $1))
      ORDER BY turn, served NULLS FIRST, asked_at NULLS FIRST, created_at, slug LIMIT $2`, [cooldownHours * 3600, limit])).rows;
}

/** `revision`: what the question looked like when its turn came; it is another one after any change of it. */
export interface DueQuestion { slug: string; question: string; member: string | null; revision: string }

/** It had its turn, whatever came of it; one that was changed meanwhile keeps the turn it was given then. */
export async function markAsked(engine: Engine, slug: string, revision: string): Promise<void> {
  await engine.query(`UPDATE standing_questions SET asked_at = now() WHERE slug = $1 AND updated_at::text = $2`, [slug, revision]);
}

/**
 * Writes the answer as the question's page and remembers what it rests on, in one transaction, so a stop in between
 * cannot make the next night pay for it again. Nothing is written when the question was pinned meanwhile or, for a
 * saved one (`revision`), changed in any way.
 */
export async function saveStandingAnswer(
  storage: Storage, a: { question: string; slug: string; sourceId: string; result: ThinkResult; revision?: string },
): Promise<{ saved: boolean; held: boolean }> {
  const engine = storage.engine();
  // Asked under the question's lock, so no change of it can land between the check and the write.
  const settle = async (tx: Engine) => {
    await refuseIfPinned(tx, a.slug);
    if (a.revision !== undefined && (await tx.query(`SELECT 1 FROM standing_questions WHERE slug = $1 AND updated_at::text = $2`, [a.slug, a.revision])).rows.length === 0) {
      throw new StandingAnswerPinned(`${a.slug} was changed while it was answered`);
    }
    await rememberEvidence(tx, a.slug, a.result.evidenceHash);
  };
  const kept = await keepsStandingPage(engine, a.slug, a.sourceId, a.result);
  const page = kept ? null : await persistThinkSynthesis(storage, { question: a.question, result: a.result, sourceId: a.sourceId, slug: a.slug, withinWrite: settle });
  // The page that stands stays: only what was read is remembered.
  if (!page?.slug) await engine.transaction(settle);
  return { saved: Boolean(page?.slug), held: (page?.pagesHeld ?? 0) > 0 };
}

const ADOPTED_KEY = "standing_questions.from_setting";

/**
 * MEMRAIN_AUTO_THINK_QUESTIONS was the list before there was one. Each question
 * in it is put on the owner's list once, so one that is removed there stays
 * gone. Returns those that wait for a free place; they are tried again each time.
 */
export async function adoptQuestionsSetting(engine: Engine, setting = process.env.MEMRAIN_AUTO_THINK_QUESTIONS ?? ""): Promise<string[]> {
  const split = (csv: string) => [...new Set(csv.split(",").map((q) => q.trim()).filter((q) => q.length > 0))];
  const now = split(setting);
  if (now.length === 0) return [];
  return engine.transaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext('memrain:standing:adopt'))`);
    const done = new Set(split((await tx.query<{ value: string }>(`SELECT value FROM config WHERE key = $1`, [ADOPTED_KEY])).rows[0]?.value ?? ""));
    const fresh = now.filter((q) => !done.has(q));
    const waiting: string[] = [];
    for (const q of fresh) {
      try {
        await put(tx, clean(q), OWNER);
      } catch (e) {
        if (!(e instanceof StandingQuestionError)) throw e;
        if (e instanceof QuestionListFull) { waiting.push(q); continue; }
        console.warn(`[standing-questions] MEMRAIN_AUTO_THINK_QUESTIONS: "${q}" was not saved: ${e.message}`);
      }
      done.add(q);
    }
    if (waiting.length < fresh.length) {
      await tx.query(`INSERT INTO config (key, value, updated_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [ADOPTED_KEY, now.filter((q) => done.has(q)).join(",")]);
    }
    return waiting;
  });
}
