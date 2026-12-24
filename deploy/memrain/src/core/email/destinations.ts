/**
 * What the email transport needs from the store that keeps the digest's
 * destinations, and the bounce counter it keeps itself.
 *
 * The destination store provides one hook, provideEmailDestinationPause():
 * pause an email destination for a reason, after checking with `matches`
 * that it still sends to the address the unsubscribe link or the refusals
 * were for (null: no check). Until a store provides it, pausing answers
 * null and nothing is paused.
 *
 * Bounces: a receiving server's permanent refusal of the recipient or the
 * message (recipient_rejected, message_rejected) counts against the
 * destination in email_bounces (migration 252); an accepted delivery clears
 * the count. The third refusal in a row pauses the destination (a later one
 * tries again if that pause did not take) and opens an `email_bouncing`
 * notification, which stays open until the store calls
 * clearEmailBounces (the destination is switched on again, changed or
 * removed). Configuration errors (a refused login, a TLS failure, a
 * server that will not relay for this account) and temporary failures never count: they are not about the recipient.
 */
import type { Engine } from "../engine/interface.ts";

export type EmailPauseReason = "unsubscribed" | "bouncing";
/** True when `address` is the one the link or the refusals were for. */
export type RecipientCheck = (address: string) => boolean;
export type PauseEmailDestinationHook = (engine: Engine, destinationId: number, reason: EmailPauseReason, matches: RecipientCheck | null) => Promise<boolean>;

let pauseHook: PauseEmailDestinationHook | null = null;

/** The destination store registers how an email destination is paused; null unregisters (tests). */
export function provideEmailDestinationPause(fn: PauseEmailDestinationHook | null): void {
  pauseHook = fn;
}

/**
 * Pause one email destination: true when it is paused now (already paused counts), false when there is no
 * such email destination or it sends to another address, null when no store has provided the hook.
 */
export async function pauseEmailDestination(engine: Engine, destinationId: number, reason: EmailPauseReason, matches: RecipientCheck | null = null): Promise<boolean | null> {
  if (pauseHook === null) return null;
  return pauseHook(engine, destinationId, reason, matches);
}

export const BOUNCE_LIMIT = 3;
const BOUNCE_CODES: ReadonlySet<string> = new Set(["recipient_rejected", "message_rejected"]);

export type EmailOutcome = { ok: true } | { ok: false; code: string; permanent: boolean };

/**
 * Count one send to an email destination. Returns whether this outcome
 * paused it (the third recipient refusal in a row).
 */
export async function recordEmailOutcome(engine: Engine, destinationId: number, outcome: EmailOutcome, now: Date = new Date()): Promise<{ paused: boolean }> {
  if (!Number.isSafeInteger(destinationId) || destinationId <= 0) return { paused: false };
  if (outcome.ok) {
    await engine.query(`DELETE FROM email_bounces WHERE destination_id = $1`, [destinationId]);
    return { paused: false };
  }
  if (!outcome.permanent || !BOUNCE_CODES.has(outcome.code)) return { paused: false };
  const r = await engine.query<{ consecutive: number }>(
    `INSERT INTO email_bounces (destination_id, consecutive, last_code, last_at) VALUES ($1, 1, $2, $3)
     ON CONFLICT (destination_id) DO UPDATE SET consecutive = email_bounces.consecutive + 1, last_code = $2, last_at = $3,
       paused_at = CASE WHEN email_bounces.paused_at IS NULL AND email_bounces.consecutive + 1 >= $4 THEN $3 ELSE email_bounces.paused_at END
     RETURNING consecutive`,
    [destinationId, outcome.code, now.toISOString(), BOUNCE_LIMIT],
  );
  const consecutive = Number(r.rows[0]?.consecutive ?? 0);
  if (consecutive >= BOUNCE_LIMIT) await pauseEmailDestination(engine, destinationId, "bouncing", null);
  return { paused: consecutive === BOUNCE_LIMIT };
}

/** Forget a destination's refusals (switched on again, changed or removed); its email_bouncing notification resolves. */
export async function clearEmailBounces(engine: Pick<Engine, "query">, destinationId: number): Promise<void> {
  await engine.query(`DELETE FROM email_bounces WHERE destination_id = $1`, [destinationId]);
}
