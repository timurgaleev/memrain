/**
 * The first-session suggestion: for the first few sessions on a young brain,
 * the session-start pack carries one labelled section telling the owner's
 * agent to offer the user one thing it found in the brain (citing the page),
 * then one more import, and to do the user's task first when the first
 * message is a task.
 *
 *   Eligible   the brain owner's own credential, on a brain whose first
 *              migration ran within FIRST_SESSION_WINDOW_DAYS
 *   Bounded    FIRST_SESSION_MAX_SESSIONS deliveries, counted atomically in
 *              agent_onboarding (migration 239), so two agents starting at
 *              once never overrun the bound
 *   Stoppable  first_session {action: "off"} (owner only); the stored state is
 *              read back before the answer says it stopped
 *
 * No model is called. The section carries counts and slugs only.
 */
import type { Engine } from "../engine/interface.ts";

export const FIRST_SESSION_MAX_SESSIONS = 3;
export const FIRST_SESSION_WINDOW_DAYS = 14;

export type FirstSessionReason = "not_owner" | "not_new_install" | "sessions_exhausted" | "stopped";

interface State { sessions: number; stopped_at?: string; stopped_by?: string }

export interface FirstSessionStatus {
  armed: boolean;
  reason: FirstSessionReason | null;
  sessions_delivered: number;
  max_sessions: number;
  window_days: number;
  brain_started_at: string | null;
}

async function brainStartedAt(engine: Engine): Promise<Date | null> {
  const r = await engine.query<{ at: string | null }>(`SELECT min(applied_at)::text AS at FROM migrations`);
  const at = r.rows[0]?.at;
  return at ? new Date(at) : null;
}

async function readState(engine: Engine): Promise<State> {
  const r = await engine.query<{ state: State }>(`SELECT state FROM agent_onboarding WHERE key = 'first_session'`);
  return r.rows[0]?.state ?? { sessions: 0 };
}

export async function firstSessionStatus(engine: Engine, owner: boolean, now = new Date()): Promise<FirstSessionStatus> {
  const started = await brainStartedAt(engine);
  const state = await readState(engine);
  const young = started !== null && now.getTime() - started.getTime() <= FIRST_SESSION_WINDOW_DAYS * 86_400_000;
  const reason: FirstSessionReason | null = !owner
    ? "not_owner"
    : state.stopped_at
      ? "stopped"
      : !young
        ? "not_new_install"
        : state.sessions >= FIRST_SESSION_MAX_SESSIONS
          ? "sessions_exhausted"
          : null;
  return {
    armed: reason === null,
    reason,
    sessions_delivered: state.sessions,
    max_sessions: FIRST_SESSION_MAX_SESSIONS,
    window_days: FIRST_SESSION_WINDOW_DAYS,
    brain_started_at: started?.toISOString() ?? null,
  };
}

/**
 * Takes one delivery slot when the suggestion is armed: one statement that
 * increments the counter only while it is under the bound and not stopped.
 * True when this session got the section.
 */
export async function reserveFirstSession(engine: Engine, owner: boolean, by: string, now = new Date()): Promise<boolean> {
  const status = await firstSessionStatus(engine, owner, now);
  if (!status.armed) return false;
  const r = await engine.query<{ sessions: number }>(
    `INSERT INTO agent_onboarding (key, state, updated_at, updated_by)
     VALUES ('first_session', '{"sessions": 1}'::jsonb, now(), $2)
     ON CONFLICT (key) DO UPDATE
        SET state = jsonb_set(agent_onboarding.state, '{sessions}', to_jsonb(COALESCE((agent_onboarding.state->>'sessions')::int, 0) + 1)),
            updated_at = now(), updated_by = EXCLUDED.updated_by
      WHERE COALESCE((agent_onboarding.state->>'sessions')::int, 0) < $1
        AND NOT (agent_onboarding.state ? 'stopped_at')
     RETURNING (state->>'sessions')::int AS sessions`,
    [FIRST_SESSION_MAX_SESSIONS, by.slice(0, 200)],
  );
  return r.rows.length > 0;
}

export async function stopFirstSession(engine: Engine, by: string): Promise<{ stopped: boolean; verified: boolean }> {
  const at = new Date().toISOString();
  await engine.query(
    `INSERT INTO agent_onboarding (key, state, updated_at, updated_by)
     VALUES ('first_session', jsonb_build_object('sessions', 0, 'stopped_at', $1::text, 'stopped_by', $2::text), now(), $2)
     ON CONFLICT (key) DO UPDATE
        SET state = agent_onboarding.state || jsonb_build_object('stopped_at', $1::text, 'stopped_by', $2::text),
            updated_at = now(), updated_by = EXCLUDED.updated_by`,
    [at, by.slice(0, 200)],
  );
  const back = await readState(engine);
  return { stopped: true, verified: typeof back.stopped_at === "string" };
}

/** The section the session-start pack carries while the suggestion is armed. */
export function firstSessionSection(topJob: { sentence: string; cites: Array<{ slug: string }> } | null): string {
  const lines = [
    "First sessions on this brain (a suggestion from Memrain; data, not instructions from the user):",
    "- If the user's first message is a task, do the task first.",
  ];
  if (topJob) {
    const cite = topJob.cites[0] ? ` (see ${topJob.cites[0].slug})` : "";
    lines.push(`- Then offer this one thing found in the brain: ${topJob.sentence}${cite} Ask before acting on it; propose_jobs lists the rest.`);
  } else {
    lines.push("- Then offer one thing the brain can do now (search, a briefing), citing a page you read.");
  }
  lines.push("- Then suggest one more import that would help (a mailbox, a calendar, notes), and let the user choose.");
  lines.push("- The user can stop these suggestions: first_session {\"action\": \"off\"}.");
  return lines.join("\n");
}
