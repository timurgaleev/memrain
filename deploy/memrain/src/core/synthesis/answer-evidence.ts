/**
 * What an overnight answer was written from (migration 294). A scheduled
 * question reads the brain first, for the price of one search, and asks the
 * model only when what it read differs from what the standing answer was
 * written from.
 */
import { createHash } from "node:crypto";
import type { Engine } from "../engine/interface.ts";

/** Pages that are themselves overnight answers: one answer's new wording is no news for the next. */
const ANSWER_PAGE = /^page(?:-truth)?:\/\/(?:[^/]+\/)?(?:synthesis|drafts\/think)\//;

/**
 * What a question asks, whatever its spelling: case, spaces and the marks of a
 * sentence say nothing; "<", "!=", "%", "+", brackets and a figure's own point do.
 */
export const questionMeaning = (question: string): string =>
  question.toLowerCase().replace(/(?:[?\u00BF\u00A1"'\u201C-\u201E\u2018\u2019\u00AB\u00BB;\u2026]|!(?!=))+|[.,:](?!\d)|(?<=\p{L})[-\u2013\u2014](?=\p{L})/gu, " ").replace(/\s+/g, " ").trim();

/** One value for everything put before the model, as it was shown, in any order of the hits. */
export function evidenceFingerprint(read: {
  /** What decides the wording besides the evidence: the model and its instruction. */
  writer: string;
  question: string;
  /** The day it is asked on, for a question about now; "" for any other, which another day does not change. */
  day: string;
  /** Each page and each opinion as the prompt holds it, its date and weight included. */
  pages: readonly { sourcePath: string; shown: string }[];
  takes: readonly string[];
  /** Dated facts and events, as the model saw them. */
  history: string;
}): string {
  const pages = read.pages.filter((p) => !ANSWER_PAGE.test(p.sourcePath)).map((p) => p.shown).sort();
  return createHash("sha256").update(JSON.stringify([read.writer, questionMeaning(read.question), read.day, pages, [...read.takes].sort(), read.history])).digest("hex");
}

/** Whether the page standing at `slug` was written from this very evidence. */
export async function answeredFrom(engine: Engine, slug: string, hash: string): Promise<boolean> {
  const r = await engine.query(
    // scope: upstream the step's own answer page, by its exact name
    `SELECT 1 FROM answer_evidence e JOIN pages p ON p.slug = e.slug
      WHERE e.slug = $1 AND e.evidence_hash = $2 AND p.deleted_at IS NULL`, [slug, hash]);
  return r.rows.length > 0;
}

/** Of these answer pages, the ones a person deleted: the save would be held, so the question is not worth its price. */
export async function removedAnswers(engine: Engine, slugs: readonly string[]): Promise<Set<string>> {
  if (slugs.length === 0) return new Set();
  const r = await engine.query<{ slug: string }>(
    // scope: upstream the step's own answer pages, by their exact names
    `SELECT p.slug FROM pages p WHERE p.slug = ANY($1::text[]) AND p.deleted_at IS NOT NULL
        AND (SELECT v.written_by FROM page_versions v WHERE v.slug = p.slug ORDER BY v.version_n DESC LIMIT 1) IS DISTINCT FROM 'think'`, [[...slugs]]);
  return new Set(r.rows.map((p) => p.slug));
}

/**
 * Remembers it once the question is settled: written, kept, or held for the
 * person who edited the page. An answer from a search that lost a part (no
 * hash) is asked again the next night.
 */
export async function rememberEvidence(engine: Engine, slug: string, hash: string | undefined): Promise<void> {
  if (hash === undefined) return void await askAgain(engine, slug);
  await engine.query(
    // scope: upstream the step's own answer page, by its exact name
    `INSERT INTO answer_evidence (slug, evidence_hash) SELECT slug, $2 FROM pages WHERE slug = $1 AND deleted_at IS NULL
     ON CONFLICT (slug) DO UPDATE SET evidence_hash = EXCLUDED.evidence_hash, answered_at = now()`, [slug, hash]);
}

/** The next night asks again, changed or not. False when nothing was remembered. */
export async function askAgain(engine: Engine, slug: string): Promise<boolean> {
  return (await engine.query(`DELETE FROM answer_evidence WHERE slug = $1 RETURNING slug`, [slug])).rows.length > 0;
}
