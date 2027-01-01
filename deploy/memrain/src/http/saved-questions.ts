/**
 * http/saved-questions.ts: the owner's saved questions (core/synthesis/standing-questions.ts), for /admin
 * (admin-approvals.ts).
 *
 *   GET   {on, can_add, per_night, max, questions, waiting?}   on: the night answers them now; per_night: the most in one night;
 *                                           waiting: questions of the server setting that found no free place
 *   POST  {action, question}                the same, after the change; it never asks the model itself
 *
 *   add      saves the question
 *   remove   takes it off the list; the page of its answer stays
 *   refresh  the next night answers it again, changed or not
 *   keep | release   the answer stays as it is | is brought up to date again
 */
import { enabledSynthesisPhases } from "../core/cycle/index.ts";
import type { Engine } from "../core/engine/interface.ts";
import { autoThinkEnabled, defaultBudget, questionsPerNight } from "../core/synthesis/auto-think.ts";
import {
  addStandingQuestion, adoptQuestionsSetting, listStandingQuestions, MAX_SAVED_QUESTIONS, pinStandingAnswer,
  refreshStandingQuestion, removeStandingQuestion, StandingQuestionError,
} from "../core/synthesis/standing-questions.ts";
import { readBodyWithCap } from "./body_limit.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

export async function savedQuestions(req: Request, engine: Engine): Promise<Response> {
  const on = enabledSynthesisPhases().includes("auto-think") && defaultBudget() > 0;
  if (req.method === "POST") {
    const sent = await readBodyWithCap(req, 8192);
    if (!sent.ok) return sent.response;
    let b: { action?: unknown; question?: unknown } | null;
    try {
      b = JSON.parse(new TextDecoder().decode(sent.buf)) as typeof b;
    } catch {
      b = null;
    }
    if (typeof b?.question !== "string") return json({ error: "send an action and a question" }, 400);
    try {
      const done = b.action === "add" ? await addStandingQuestion(engine, b.question)
        : b.action === "remove" ? await removeStandingQuestion(engine, b.question)
        : b.action === "refresh" ? await refreshStandingQuestion(engine, b.question)
        : b.action === "keep" || b.action === "release" ? await pinStandingAnswer(engine, b.question, b.action === "keep")
        : undefined;
      if (done === undefined) return json({ error: "action must be add, remove, refresh, keep or release" }, 400);
      if (done === null || done === false) return json({ error: "this question is not on your list" }, 404);
    } catch (e) {
      if (e instanceof StandingQuestionError) return json({ error: e.message }, 400);
      throw e;
    }
  }
  // After a removal too, which makes a place.
  const waiting = autoThinkEnabled() ? await adoptQuestionsSetting(engine) : [];
  return json({ on, can_add: true, per_night: questionsPerNight(), max: MAX_SAVED_QUESTIONS, questions: await listStandingQuestions(engine), ...(waiting.length > 0 ? { waiting } : {}) });
}
