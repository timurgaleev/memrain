/**
 * The owner's standing questions for deep synthesis (migration 237).
 *
 * Deep synthesis asks a few standing questions each run and rewrites the
 * answer page of each (synthesis/<question-slug>). The owner adds questions of
 * their own; they are asked before the ones derived from concept titles. The
 * owner can also pin the answer standing on a question's page: a pinned
 * question is not asked and its page is not rewritten until it is unpinned.
 * A question is keyed by its page slug, so a derived question can be pinned
 * too. Local CLI only (`memrain standing …`).
 */
import type { Engine } from "../engine/interface.ts";
import { standingSynthesisSlug } from "./think-persist.ts";

export interface StandingQuestion {
  slug: string;
  question: string;
  pinned: boolean;
  /** Whether an answer page exists for it. */
  answered: boolean;
}

export class StandingQuestionError extends Error {}

function clean(question: string): string {
  const q = question.replace(/\s+/g, " ").trim();
  if (q.length === 0 || q.length > 500) throw new StandingQuestionError("a standing question is 1 to 500 characters");
  const slug = standingSynthesisSlug(q);
  if (!/^synthesis\/[a-z0-9-]{1,80}$/.test(slug) || slug === "synthesis/untitled") {
    throw new StandingQuestionError("a standing question needs letters or digits");
  }
  return q;
}

export async function addStandingQuestion(engine: Engine, question: string): Promise<StandingQuestion> {
  const q = clean(question);
  const slug = standingSynthesisSlug(q);
  const r = await engine.query<{ pinned: boolean }>(
    `INSERT INTO standing_questions (slug, question) VALUES ($1, $2)
     ON CONFLICT (slug) DO UPDATE SET question = EXCLUDED.question, updated_at = now() RETURNING pinned`,
    [slug, q],
  );
  return { slug, question: q, pinned: r.rows[0]!.pinned, answered: await answered(engine, slug) };
}

export async function removeStandingQuestion(engine: Engine, question: string): Promise<boolean> {
  const r = await engine.query(`DELETE FROM standing_questions WHERE slug = $1 RETURNING slug`, [standingSynthesisSlug(clean(question))]);
  return r.rows.length > 0;
}

export class StandingAnswerPinned extends Error {}

/** The lock a pin and the save of that question's answer both take, so neither lands inside the other. */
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

/** Pins (or unpins) the answer of a question; pinning a question that is not listed adds it. */
export async function pinStandingAnswer(engine: Engine, question: string, pinned: boolean): Promise<StandingQuestion | null> {
  const q = clean(question);
  const slug = standingSynthesisSlug(q);
  const r = await engine.transaction(async (tx) => {
    await lockStandingSlug(tx, slug);
    return pinned
      ? tx.query<{ question: string }>(
        `INSERT INTO standing_questions (slug, question, pinned) VALUES ($1, $2, true)
         ON CONFLICT (slug) DO UPDATE SET pinned = true, updated_at = now() RETURNING question`, [slug, q])
      : tx.query<{ question: string }>(
        `UPDATE standing_questions SET pinned = false, updated_at = now() WHERE slug = $1 RETURNING question`, [slug]);
  });
  if (r.rows.length === 0) return null;
  return { slug, question: r.rows[0]!.question, pinned, answered: await answered(engine, slug) };
}

async function answered(engine: Engine, slug: string): Promise<boolean> {
  // scope: operator-only whether the owner's question has an answer page yet
  const r = await engine.query(`SELECT 1 FROM pages WHERE slug = $1 AND deleted_at IS NULL`, [slug]);
  return r.rows.length > 0;
}

export async function listStandingQuestions(engine: Engine): Promise<StandingQuestion[]> {
  const r = await engine.query<StandingQuestion>(
    // scope: operator-only the owner's standing questions for the local CLI
    `SELECT q.slug, q.question, q.pinned, EXISTS (SELECT 1 FROM pages p WHERE p.slug = q.slug AND p.deleted_at IS NULL) AS answered
       FROM standing_questions q ORDER BY q.created_at, q.slug`,
  );
  return r.rows;
}

/** Of these questions' slugs, the ones whose answers the owner pinned. */
export async function pinnedStandingSlugs(engine: Engine, slugs: readonly string[]): Promise<Set<string>> {
  if (slugs.length === 0) return new Set();
  const r = await engine.query<{ slug: string }>(`SELECT slug FROM standing_questions WHERE pinned AND slug = ANY($1::text[])`, [[...slugs]]);
  return new Set(r.rows.map((x) => x.slug));
}

/** The owner's own questions whose answers are not pinned, oldest first. */
export async function ownerStandingQuestions(engine: Engine, limit: number): Promise<string[]> {
  const r = await engine.query<{ question: string }>(
    `SELECT question FROM standing_questions WHERE NOT pinned ORDER BY created_at, slug LIMIT $1`, [limit]);
  return r.rows.map((x) => x.question);
}
