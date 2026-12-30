/**
 * Job proposals: a few jobs the owner's agent could take on, found in data
 * already in the brain with no model call, ranked by estimated minutes saved.
 *
 *   waiting_on_you  open loops where the owner promised something, owes a
 *                   decision or an RSVP (commitment_owed_by_me,
 *                   decision_pending, rsvp_owed)
 *   owe_reply       mail and chat threads the owner owes a reply on
 *                   (unanswered_inbound)
 *   chase_replies   threads where others owe the owner a reply or a promise
 *                   (unanswered_outbound, commitment_owed_to_me)
 *
 * Each job carries a count, the pages it rests on (slugs only), a sentence
 * with counts only (never page text, names or subjects), an estimate (units
 * times a stated minutes-per-unit assumption, never summed across jobs), the
 * skill or command that does it, and an offer id: a short hash of the signal,
 * window, count and pages, so an answer binds to the job as it was offered.
 * Answers live in agent_onboarding (migration 239); a declined job is not
 * offered again, an accepted one stays listed with its decision.
 */
import { createHash } from "node:crypto";
import type { Engine } from "../engine/interface.ts";
import { OperationError } from "../operation-error.ts";
import { andSourceScope } from "../source-scope.ts";

export const PROPOSE_SIGNALS = ["waiting_on_you", "owe_reply", "chase_replies"] as const;
export type ProposeSignal = typeof PROPOSE_SIGNALS[number];
export const PROPOSE_DEFAULT_DAYS = 7;
export const PROPOSE_MAX_DAYS = 90;
const MAX_CITES = 5;

const LOOP_TYPES: Record<ProposeSignal, readonly string[]> = {
  waiting_on_you: ["commitment_owed_by_me", "decision_pending", "rsvp_owed"],
  owe_reply: ["unanswered_inbound"],
  chase_replies: ["unanswered_outbound", "commitment_owed_to_me"],
};

/** Minutes one unit of the job takes by hand: an assumption, stated with every estimate. */
const MINUTES_PER_UNIT: Record<ProposeSignal, number> = { waiting_on_you: 6, owe_reply: 4, chase_replies: 2 };

const HANDLED_BY: Record<ProposeSignal, { skill: string; fallback: string }> = {
  waiting_on_you: { skill: "mail-loops", fallback: "loops_list {\"type\": \"commitment_owed_by_me\"}" },
  owe_reply: { skill: "mail-loops", fallback: "loops_list {\"type\": \"unanswered_inbound\"}" },
  chase_replies: { skill: "mail-loops", fallback: "loops_list {\"type\": \"unanswered_outbound\"}" },
};

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
function sentenceFor(signal: ProposeSignal, n: number): string {
  switch (signal) {
    case "waiting_on_you": return `${n} ${plural(n, "thing is", "things are")} waiting on you: a promise you made, a decision or an RSVP you owe.`;
    case "owe_reply": return `You owe a reply on ${n} ${plural(n, "thread", "threads")}.`;
    case "chase_replies": return `${n} ${plural(n, "thread waits", "threads wait")} on someone else's reply or promise; a short nudge could close ${plural(n, "it", "them")}.`;
  }
}

export interface ProposedJob {
  rank: number;
  signal: ProposeSignal;
  count: number;
  sentence: string;
  cites: Array<{ source_id: string; slug: string }>;
  estimate: { minutes: number; minutes_per_unit: number; units: number; basis: string };
  handled_by: { skill: string; fallback: string };
  decision: { decision: "accepted" | "declined"; at: string } | null;
  offer: string;
}

export interface ProposeResult {
  days: number;
  as_of: string;
  jobs: ProposedJob[];
  /** Signals that found nothing in the window. */
  quiet: ProposeSignal[];
  /** Signals the owner declined; not offered again. */
  declined: ProposeSignal[];
  empty?: { fix: string };
}

export function isProposeSignal(v: unknown): v is ProposeSignal {
  return typeof v === "string" && (PROPOSE_SIGNALS as readonly string[]).includes(v);
}

export function parseDays(raw: unknown): number {
  if (raw === undefined || raw === null) return PROPOSE_DEFAULT_DAYS;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > PROPOSE_MAX_DAYS) {
    throw new OperationError("invalid_params", `propose_jobs: \`days\` must be a whole number from 1 to ${PROPOSE_MAX_DAYS}`, "Pass e.g. 7, or omit it.");
  }
  return raw;
}

interface Decision { decision: "accepted" | "declined"; offer: string | null; at: string; by: string }

async function readDecisions(engine: Engine): Promise<Map<ProposeSignal, Decision>> {
  const rows = await engine.query<{ key: string; state: Decision; updated_at: string }>(
    `SELECT key, state, updated_at::text AS updated_at FROM agent_onboarding WHERE key LIKE 'job:%'`,
  );
  const out = new Map<ProposeSignal, Decision>();
  for (const r of rows.rows) {
    const signal = r.key.slice(4);
    if (isProposeSignal(signal) && (r.state.decision === "accepted" || r.state.decision === "declined")) out.set(signal, r.state);
  }
  return out;
}

function offerOf(signal: ProposeSignal, days: number, count: number, loops: string, scope: readonly string[] | undefined): string {
  const h = createHash("sha256");
  // Every qualifying loop and its last activity, not only the cited pages: one loop closing while another opens
  // changes the offer.
  h.update(JSON.stringify([signal, days, count, loops, scope === undefined ? null : [...scope].sort()]));
  return h.digest("hex").slice(0, 12);
}

async function countSignal(
  engine: Engine,
  signal: ProposeSignal,
  since: Date,
  sourceIds: readonly string[] | undefined,
): Promise<{ count: number; cites: ProposedJob["cites"]; loops: string }> {
  const params: unknown[] = [LOOP_TYPES[signal], since.toISOString()];
  const where = `l.status = 'open' AND l.loop_type = ANY($1::text[]) AND l.last_activity_at >= $2::timestamptz${andSourceScope("l.source_id", sourceIds, params)}`;
  // scope: upstream `where` carries andSourceScope over the caller's read sources; counts only
  const head = (await engine.query<{ n: number; ids: string | null }>(
    `SELECT count(*)::int AS n, md5(string_agg(l.id::text || ':' || l.last_activity_at::text, ',' ORDER BY l.id)) AS ids FROM open_loops l WHERE ${where}`, params)).rows[0];
  const n = head?.n ?? 0;
  if (n === 0) return { count: 0, cites: [], loops: "" };
  const cites = await engine.query<{ source_id: string; slug: string }>(
    // scope: upstream `where` carries andSourceScope over the caller's read sources; slugs only
    `SELECT source_id, slug FROM (
       SELECT DISTINCT ON (l.source_id, l.page_slug) l.source_id, l.page_slug AS slug, l.last_activity_at
         FROM open_loops l
        WHERE ${where} AND l.page_slug IS NOT NULL
        ORDER BY l.source_id, l.page_slug, l.last_activity_at DESC
     ) c ORDER BY c.last_activity_at DESC, c.slug LIMIT ${MAX_CITES}`,
    params,
  );
  return { count: n, cites: cites.rows, loops: head?.ids ?? "" };
}

export async function proposeJobs(
  engine: Engine,
  opts: { days?: number; sourceIds: readonly string[] | undefined; now?: Date },
): Promise<ProposeResult> {
  const days = opts.days ?? PROPOSE_DEFAULT_DAYS;
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - days * 86_400_000);
  const decisions = await readDecisions(engine);
  const found: Omit<ProposedJob, "rank">[] = [];
  const quiet: ProposeSignal[] = [];
  const declined: ProposeSignal[] = [];
  for (const signal of PROPOSE_SIGNALS) {
    const d = decisions.get(signal);
    if (d?.decision === "declined") {
      declined.push(signal);
      continue;
    }
    const { count, cites, loops } = await countSignal(engine, signal, since, opts.sourceIds);
    if (count === 0) {
      quiet.push(signal);
      continue;
    }
    const per = MINUTES_PER_UNIT[signal];
    found.push({
      signal,
      count,
      sentence: sentenceFor(signal, count),
      cites,
      estimate: { minutes: count * per, minutes_per_unit: per, units: count, basis: `${count} x ${per} min, an assumption; never add estimates across jobs` },
      handled_by: HANDLED_BY[signal],
      decision: d ? { decision: d.decision, at: d.at } : null,
      offer: offerOf(signal, days, count, loops, opts.sourceIds),
    });
  }
  found.sort((a, b) => b.estimate.minutes - a.estimate.minutes || PROPOSE_SIGNALS.indexOf(a.signal) - PROPOSE_SIGNALS.indexOf(b.signal));
  const jobs = found.map((j, i) => ({ rank: i + 1, ...j }));
  return {
    days,
    as_of: now.toISOString(),
    jobs,
    quiet,
    declined,
    ...(jobs.length === 0 ? { empty: { fix: "No open loops in the window. Connect a mailbox (Connected accounts in the admin panel), let it sync, then ask again." } } : {}),
  };
}

/**
 * Records the owner's answer for one signal, bound to the offer it was given:
 * when the job changed since (other count or pages) an accept is refused and
 * nothing is stored. Reads the answer back.
 */
export async function decideProposal(
  engine: Engine,
  input: { signal: ProposeSignal; decision: "accepted" | "declined"; offer?: string; days?: number; by: string; sourceIds: readonly string[] | undefined },
): Promise<{ signal: ProposeSignal; decision: "accepted" | "declined"; verified: boolean }> {
  if (input.offer !== undefined && !/^[0-9a-f]{12}$/.test(input.offer)) {
    throw new OperationError("invalid_params", "propose_jobs: `offer` is the 12-character id propose_jobs returned", "Pass the job's offer id.");
  }
  if (input.decision === "accepted") {
    if (input.offer === undefined) throw new OperationError("invalid_params", "propose_jobs: accept needs the job's `offer` id", "List the jobs first and pass the offer id of the one the user accepted.");
    const now = await proposeJobs(engine, { days: input.days ?? PROPOSE_DEFAULT_DAYS, sourceIds: input.sourceIds });
    const job = now.jobs.find((j) => j.signal === input.signal);
    if (!job || job.offer !== input.offer) {
      throw new OperationError("conflict", `propose_jobs: the ${input.signal} job changed since it was offered, so nothing was recorded`, "List the jobs again and offer the job as it is now.");
    }
  }
  const state = { decision: input.decision, offer: input.offer ?? null, at: new Date().toISOString(), by: input.by };
  await engine.query(
    `INSERT INTO agent_onboarding (key, state, updated_at, updated_by) VALUES ($1, $2::text::jsonb, now(), $3)
     ON CONFLICT (key) DO UPDATE SET state = EXCLUDED.state, updated_at = now(), updated_by = EXCLUDED.updated_by`,
    [`job:${input.signal}`, JSON.stringify(state), input.by.slice(0, 200)],
  );
  const back = (await readDecisions(engine)).get(input.signal);
  return { signal: input.signal, decision: input.decision, verified: back?.decision === input.decision && back.at === state.at };
}
