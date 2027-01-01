/**
 * learned-note phase: records what the background runs produced in the last
 * week in the learned note (core/learning/learned.ts), so the Home figure and
 * the session-start line are right without anyone asking for the note first.
 * Pointers only, each target once; no model is called. The note is the
 * owner's: on a team brain a source another member holds is left out.
 */
import type { Engine } from "../engine/interface.ts";
import { deriveLearned, learnedWindowStart } from "../learning/learned.ts";
import { readMemberSources } from "../member-isolation.ts";
import { ownerMemberId } from "../brain-owner.ts";

export interface LearnedNoteResult { recorded: number }

/** The sources the owner's note is made from: all but those another member holds; undefined when nobody else is here. */
export async function learnedNoteSources(engine: Engine): Promise<string[] | undefined> {
  const { team, holders } = await readMemberSources(engine, false);
  if (!team) return undefined;
  const owner = await ownerMemberId(engine);
  // scope: operator-only source ids, never content
  const all = await engine.query<{ id: string }>(`SELECT id FROM sources ORDER BY id`);
  return all.rows.map((r) => r.id).filter((id) => !holders.has(id) || holders.get(id) === owner);
}

export async function learnedNotePhase(engine: Engine, now: Date = new Date()): Promise<LearnedNoteResult> {
  return { recorded: await deriveLearned(engine, learnedWindowStart(now), await learnedNoteSources(engine)) };
}
