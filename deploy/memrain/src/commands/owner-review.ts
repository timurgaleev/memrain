/**
 * The owner's review lists and decisions for three opt-in synthesis steps.
 * Every answer is one JSON object. The admin's Approvals page has the first
 * and the last list too; saved questions are on the page of the overnight feature.
 *
 *   edge-contradictions list [--limit N]   relationships of one page that cannot both hold (review only)
 *   edge-contradictions dismiss <id>       mark one reviewed
 *   standing list                          the owner's saved questions and pins
 *   standing add|remove <question>         a question the night answers on a page of its own
 *   standing refresh <question>            answer it again in the next night, also when nothing changed
 *   standing pin|unpin <question>          keep (or release) the answer standing on its page
 *   people candidates [--limit N]          people named in the owner's mail or chat, no page yet
 *   people approve|reject <slug>…          approved ones get a private page (MEMRAIN_PEOPLE_SYNTH)
 *   people decisions                       what was approved, rejected or written
 */
import { loadConfig } from "../core/config.ts";
import { Storage } from "../core/storage.ts";
import { dismissEdgeContradiction, listEdgeContradictions } from "../core/synthesis/edge-contradictions.ts";
import {
  addStandingQuestion,
  listStandingQuestions,
  pinStandingAnswer,
  refreshStandingQuestion,
  removeStandingQuestion,
  StandingQuestionError,
} from "../core/synthesis/standing-questions.ts";
import {
  approvePeopleCandidates,
  listPeopleCandidates,
  listPeopleDecisions,
  PeopleError,
  rejectPeopleCandidates,
} from "../core/synthesis/people.ts";
import { withStorage } from "./with-storage.ts";

export interface OwnerReviewOptions {
  cmd: "edge-contradictions" | "standing" | "people";
  sub: string;
  args: string[];
  limit?: number;
  configPath?: string;
  storage?: Storage;
}

const USAGE: Record<OwnerReviewOptions["cmd"], string> = {
  "edge-contradictions": "usage: memrain edge-contradictions list [--limit N] | dismiss <id>",
  "standing": "usage: memrain standing list | add|remove|refresh|pin|unpin <question>",
  "people": "usage: memrain people candidates [--limit N] | decisions | approve|reject <slug>...",
};

class UsageError extends Error {}

async function answer(storage: Storage, opts: OwnerReviewOptions): Promise<unknown> {
  const e = storage.engine();
  const text = opts.args.join(" ").trim();
  const need = () => { if (text === "") throw new UsageError(USAGE[opts.cmd]); return text; };
  switch (`${opts.cmd} ${opts.sub}`) {
    case "edge-contradictions list":
      return { open: await listEdgeContradictions(e, opts.limit ?? 100) };
    case "edge-contradictions dismiss": {
      const id = Number(need());
      if (!Number.isSafeInteger(id) || id <= 0) throw new UsageError(USAGE[opts.cmd]);
      return { id, dismissed: await dismissEdgeContradiction(e, id) };
    }
    case "standing list":
      return { questions: await listStandingQuestions(e) };
    case "standing add":
      return await addStandingQuestion(e, need());
    case "standing remove":
      return { removed: await removeStandingQuestion(e, need()) };
    case "standing refresh": {
      const q = await refreshStandingQuestion(e, need());
      if (q === null) throw new UsageError(`not a saved question: ${text}`);
      return q;
    }
    case "standing pin":
    case "standing unpin": {
      const q = await pinStandingAnswer(e, need(), opts.sub === "pin");
      if (q === null) throw new UsageError(`not a saved question: ${text}`);
      return q;
    }
    case "people candidates":
      return { candidates: await listPeopleCandidates(e, opts.limit ?? 50) };
    case "people decisions":
      return { decisions: await listPeopleDecisions(e) };
    case "people approve":
    case "people reject": {
      if (opts.args.length === 0) throw new UsageError(USAGE[opts.cmd]);
      const done = opts.sub === "approve" ? await approvePeopleCandidates(e, opts.args) : await rejectPeopleCandidates(e, opts.args);
      return { [opts.sub === "approve" ? "approved" : "rejected"]: done, unchanged: opts.args.filter((s) => !done.includes(s)) };
    }
    default:
      throw new UsageError(USAGE[opts.cmd]);
  }
}

export async function runOwnerReview(opts: OwnerReviewOptions): Promise<number> {
  const storage = opts.storage ?? new Storage(loadConfig(opts.configPath));
  return withStorage(storage, async () => {
    try {
      console.log(JSON.stringify({ ok: true, ...(await answer(storage, opts) as object) }, null, 2));
      return 0;
    } catch (e) {
      if (e instanceof UsageError || e instanceof StandingQuestionError || e instanceof PeopleError) {
        console.error(`memrain ${opts.cmd}: ${e.message}`);
        return e instanceof UsageError ? 2 : 1;
      }
      throw e;
    }
  }, { owned: opts.storage === undefined });
}
