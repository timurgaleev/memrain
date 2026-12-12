/**
 * `digest` as a scheduled daemon: every morning at 07:00 Europe/Berlin the
 * scheduler queues one run per person who gets the digest, spread over ten
 * minutes, and each run sends that person's digest to their own confirmed
 * Telegram chats (core/digest/job.ts). Free: no model call.
 *
 * A run's target is the person, not a source: `operator` for the owner and
 * `member:<id>` for a member (the chat owner keys of core/chat/chat-access.ts),
 * so the scheduler's window id `daemon:digest:<person>:<window>` makes it one
 * digest per person per morning, and a 07:00 missed by a restart is caught up
 * within the scheduler's catch-up age, once.
 *
 * Who gets one: nobody unless MEMRAIN_DIGEST=1 and the daemon is enabled
 * (`memrain daemons enable digest`; it is off by default) with
 * MEMRAIN_DAEMONS=1. Then the owner, while the bot is connected and switched
 * on, the owner has a confirmed chat and has not sent `/digest off`; and each
 * enabled member with a personal source and a confirmed chat who sent
 * `/digest on`. The choice is the person's (members.digest_opt_in,
 * telegram_bot.owner_digest), whichever of their chats it was sent from. Every
 * condition is checked again when the run sends.
 */
import type { Engine } from "../engine/interface.ts";
import type { DaemonSpec, DaemonTarget } from "../daemons/registry.ts";

export const DIGEST_JOB_KIND = "digest";
export const DIGEST_TIMEZONE = "Europe/Berlin";
export const OPERATOR_RECIPIENT = "operator";
const MEMBER_PREFIX = "member:";

/** MEMRAIN_DIGEST=1: the morning digest may be sent at all. */
export function digestFeatureOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MEMRAIN_DIGEST?.trim() === "1";
}

/** The member a recipient key names, null for the owner; undefined for a key that is neither. */
export function recipientMember(key: string): string | null | undefined {
  if (key === OPERATOR_RECIPIENT) return null;
  if (key.startsWith(MEMBER_PREFIX) && key.length > MEMBER_PREFIX.length) return key.slice(MEMBER_PREFIX.length);
  return undefined;
}

export function recipientKey(memberId: string | null): string {
  return memberId === null ? OPERATOR_RECIPIENT : `${MEMBER_PREFIX}${memberId}`;
}

/** Everyone who gets a digest this morning, in one query. Empty while MEMRAIN_DIGEST is off. */
export async function digestTargets(engine: Pick<Engine, "query">, env: NodeJS.ProcessEnv = process.env): Promise<DaemonTarget[]> {
  if (!digestFeatureOn(env)) return [];
  const r = await engine.query<{ recipient: string }>(
    `SELECT $1::text AS recipient
      WHERE EXISTS (SELECT 1 FROM telegram_bot b WHERE b.id = 1 AND b.enabled AND b.connected_at IS NOT NULL AND b.owner_digest)
        AND EXISTS (SELECT 1 FROM telegram_chats c WHERE c.state = 'approved' AND c.member_id IS NULL)
     UNION ALL
     SELECT $2::text || m.id FROM members m
      WHERE m.digest_opt_in AND m.status = 'enabled' AND m.personal_source_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM telegram_chats c WHERE c.state = 'approved' AND c.member_id = m.id)
        AND EXISTS (SELECT 1 FROM telegram_bot b WHERE b.id = 1 AND b.enabled AND b.connected_at IS NOT NULL)
     ORDER BY 1`,
    [OPERATOR_RECIPIENT, MEMBER_PREFIX],
  );
  return r.rows.map(row => ({ sourceId: row.recipient }));
}

/** Whether the person wants the digest: a member only after `/digest on`, the owner until `/digest off`. */
export async function digestWanted(engine: Pick<Engine, "query">, memberId: string | null): Promise<boolean> {
  const r = memberId === null
    ? await engine.query<{ on: boolean }>(`SELECT owner_digest AS on FROM telegram_bot WHERE id = 1`)
    : await engine.query<{ on: boolean }>(`SELECT digest_opt_in AS on FROM members WHERE id = $1`, [memberId]);
  return r.rows[0]?.on === true;
}

/** Record the person's choice. False when there is nothing to record it on (no bot row, no such member). */
export async function setDigestWanted(engine: Pick<Engine, "query">, memberId: string | null, on: boolean): Promise<boolean> {
  const r = memberId === null
    ? await engine.query(`UPDATE telegram_bot SET owner_digest = $1, updated_at = now() WHERE id = 1 RETURNING id`, [on])
    : await engine.query(`UPDATE members SET digest_opt_in = $2 WHERE id = $1 RETURNING id`, [memberId, on]);
  return r.rows.length > 0;
}

export const DIGEST_DAEMON: DaemonSpec = {
  name: "digest",
  kind: DIGEST_JOB_KIND,
  schedule: { cron: "0 7 * * *", timezone: DIGEST_TIMEZONE },
  lane: "short",
  paid: false,
  defaultEnabled: false,
  targets: (engine) => digestTargets(engine),
  timeoutMs: 5 * 60_000,
  spreadMs: 10 * 60_000,
  // A retry sends only to the chats whose delivery is not recorded as sent (job.ts).
  maxRetries: 2,
};
