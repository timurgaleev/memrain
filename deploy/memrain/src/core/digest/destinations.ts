/**
 * Where the morning digest goes (digest_destinations, migration 251): the
 * person's Telegram chats, and the owner's Slack, Teams and Google Chat
 * channels and email address.
 *
 * Telegram: every approved chat of the person is a destination, added the
 * first time the digest or the admin sees it (syncTelegramDestinations):
 * active, so linking a chat still brings the digest there, unless the person
 * has Telegram destinations and all of them are paused (they switched
 * Telegram off; a newly linked chat respects that). Unticking a chat pauses
 * its destination, and the pause stays.
 *
 * The owner adds any channel of theirs and one email address. A webhook
 * channel posts into a space others may read: the admin says so beside it.
 *
 * State: active destinations get the digest; paused ones do not (switched
 * off, unsubscribed, or paused by the email transport after bounces);
 * FAILURES_TO_FAIL permanent failures in a row make a Slack, Teams or Google
 * Chat destination `failing`, shown in the admin, until the person switches
 * it on again. Email refusals are counted by the email transport only
 * (core/email/destinations.ts, email_bounces), which pauses the destination
 * through the hook this store provides (pauseEmailDestinationRow); switching
 * an email destination on again, changing its address or removing it clears
 * that count.
 *
 * Item links outside Telegram point at a page that needs the admin
 * session (http/digest-routes.ts). Their reference is random and stored with
 * the delivery (item_refs): it names an item, it grants nothing.
 */
import { randomBytes } from "node:crypto";
import type { Engine } from "../engine/interface.ts";
import { clearEmailBounces, type EmailPauseReason, type RecipientCheck } from "../email/destinations.ts";
import { checkAddress } from "../email/message.ts";
import { CHAT_TYPES, type ChatType } from "../notifications/channels.ts";
import { OPERATOR_RECIPIENT, recipientKey } from "./daemon.ts";

export type DestinationType = "telegram" | ChatType | "email";
export type DestinationState = "active" | "paused" | "failing";

export interface Destination {
  id: number;
  recipient: string;
  type: DestinationType;
  chatId: string | null;
  channelId: number | null;
  /** The address of an email destination; null for every other type. */
  email: string | null;
  state: DestinationState;
  failures: number;
  lastError: string | null;
}

/** A destination as the admin lists it: what it is called, never a URL. */
export interface DestinationView {
  id: number;
  type: DestinationType;
  /** The chat's or channel's name, or the address. */
  label: string;
  state: DestinationState;
  last_error: string | null;
}

/** Permanent failures in a row that mark a destination `failing`. */
export const FAILURES_TO_FAIL = 3;
const REF_RE = /^[\w-]{16}$/;

export class DestinationError extends Error {
  constructor(readonly code: "bad_email" | "not_found" | "not_allowed", message: string) {
    super(message);
    this.name = "DestinationError";
  }
}

interface Row {
  id: number | string; recipient: string; type: DestinationType; chat_id: string | null; channel_id: number | string | null;
  email: string | null; state: DestinationState; failures: number; last_error: string | null;
}

const toDestination = (r: Row): Destination => ({
  id: Number(r.id), recipient: r.recipient, type: r.type, chatId: r.chat_id === null ? null : String(r.chat_id),
  channelId: r.channel_id === null ? null : Number(r.channel_id), email: r.email, state: r.state, failures: Number(r.failures), lastError: r.last_error,
});

const COLUMNS = "id, recipient, type, chat_id::text AS chat_id, channel_id, email, state, failures, last_error";

/** One plain address, by the check the message itself is built with: an address saved here is one that can be sent to. */
export function cleanEmail(raw: unknown): string {
  if (typeof raw !== "string") throw new DestinationError("bad_email", "the address must be text");
  const text = raw.trim();
  try {
    checkAddress(text);
  } catch {
    throw new DestinationError("bad_email", "that is not one email address");
  }
  return text;
}

/**
 * Add each approved Telegram chat of the person as a destination, once:
 * active, or paused when the person has Telegram destinations and none is
 * active (they switched Telegram off).
 */
export async function syncTelegramDestinations(engine: Pick<Engine, "query">, memberId: string | null): Promise<void> {
  await engine.query(
    `INSERT INTO digest_destinations (recipient, type, chat_id, state)
     SELECT $1, 'telegram', c.chat_id,
            CASE WHEN EXISTS (SELECT 1 FROM digest_destinations t WHERE t.recipient = $1 AND t.type = 'telegram')
                  AND NOT EXISTS (SELECT 1 FROM digest_destinations t WHERE t.recipient = $1 AND t.type = 'telegram' AND t.state = 'active')
                 THEN 'paused' ELSE 'active' END
       FROM telegram_chats c WHERE c.state = 'approved' AND c.member_id IS NOT DISTINCT FROM $2::text
     ON CONFLICT DO NOTHING`,
    [recipientKey(memberId), memberId],
  );
}

/** The person's destinations of every state, Telegram first. */
export async function destinationsOf(engine: Pick<Engine, "query">, recipient: string): Promise<Destination[]> {
  const r = await engine.query<Row>(
    `SELECT ${COLUMNS} FROM digest_destinations WHERE recipient = $1
      ORDER BY CASE type WHEN 'telegram' THEN 0 WHEN 'email' THEN 2 ELSE 1 END, id`,
    [recipient],
  );
  return r.rows.map(toDestination);
}

/** One destination of this person, or null. */
export async function destinationOf(engine: Pick<Engine, "query">, recipient: string, id: number): Promise<Destination | null> {
  const r = await engine.query<Row>(`SELECT ${COLUMNS} FROM digest_destinations WHERE id = $1 AND recipient = $2`, [id, recipient]);
  return r.rows[0] ? toDestination(r.rows[0]) : null;
}

/** The person's destinations with their names, for the admin. */
export async function listDestinations(engine: Pick<Engine, "query">, memberId: string | null): Promise<DestinationView[]> {
  await syncTelegramDestinations(engine, memberId);
  const r = await engine.query<{ id: number | string; type: DestinationType; label: string | null; state: DestinationState; last_error: string | null }>(
    `SELECT d.id, d.type, d.state, d.last_error,
            CASE d.type
              WHEN 'telegram' THEN COALESCE(NULLIF(c.label, ''), 'Telegram chat')
              WHEN 'email' THEN COALESCE(d.email, '')
              ELSE n.label END AS label
       FROM digest_destinations d
       LEFT JOIN telegram_chats c ON d.type = 'telegram' AND c.chat_id = d.chat_id AND c.state = 'approved'
       LEFT JOIN notification_channels n ON n.id = d.channel_id
      WHERE d.recipient = $1 AND (d.type <> 'telegram' OR c.chat_id IS NOT NULL)
      ORDER BY CASE d.type WHEN 'telegram' THEN 0 WHEN 'email' THEN 2 ELSE 1 END, d.id`,
    [recipientKey(memberId)],
  );
  return r.rows.map(row => ({ id: Number(row.id), type: row.type, label: row.label ?? "", state: row.state, last_error: row.last_error }));
}

/** Switch one of the person's destinations on (active, failures and email refusals forgotten) or off (paused). False: no such destination of theirs. */
export async function setDestinationActive(engine: Pick<Engine, "query">, recipient: string, id: number, on: boolean): Promise<boolean> {
  // Refusals are forgotten before the switch, so a bounce pause still in flight finds no count and leaves it on.
  // The place is locked before its refusals: a change of address removes it first and them after.
  if (on) {
    const r = await engine.query<{ type: string }>(`SELECT type FROM digest_destinations WHERE id = $1 AND recipient = $2 FOR NO KEY UPDATE`, [id, recipient]);
    if (r.rows[0]?.type === "email") await clearEmailBounces(engine, id);
  }
  const r = await engine.query(
    `UPDATE digest_destinations SET state = $3, failures = CASE WHEN $3 = 'active' THEN 0 ELSE failures END,
            last_error = CASE WHEN $3 = 'active' THEN NULL ELSE last_error END, updated_at = now()
      WHERE id = $1 AND recipient = $2 RETURNING id`,
    [id, recipient, on ? "active" : "paused"],
  );
  return r.rows.length > 0;
}

/** Send the owner's digest to one of their Slack, Teams or Google Chat channels too (or again). Returns the destination id. */
export async function addChannelDestination(engine: Pick<Engine, "query">, channelId: number): Promise<number> {
  const ch = await engine.query<{ type: string }>(`SELECT type FROM notification_channels WHERE id = $1`, [channelId]);
  const type = ch.rows[0]?.type;
  if (type === undefined || !(CHAT_TYPES as readonly string[]).includes(type)) throw new DestinationError("not_found", "no such Slack, Teams or Google Chat channel");
  const r = await engine.query<{ id: number | string }>(
    `INSERT INTO digest_destinations (recipient, type, channel_id) VALUES ($1, $2, $3)
     ON CONFLICT (recipient, channel_id) WHERE channel_id IS NOT NULL
     DO UPDATE SET state = 'active', failures = 0, last_error = NULL, updated_at = now()
     RETURNING id`,
    [OPERATOR_RECIPIENT, type, channelId],
  );
  return Number(r.rows[0]!.id);
}

/**
 * The owner's email destination: set to `address` (active), or removed with
 * null. One address at a time; changing it starts it afresh (a new row: the
 * old one's refusal count goes with it, email_bounces cascades).
 */
export async function setOwnerEmail(engine: Engine, address: string | null): Promise<number | null> {
  const email = address === null ? null : cleanEmail(address);
  return engine.transaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext('memrain:digest-destinations:operator'))`);
    const old = await tx.query<{ id: number | string; email: string | null }>(
      `SELECT id, email FROM digest_destinations WHERE recipient = $1 AND type = 'email' FOR NO KEY UPDATE`, [OPERATOR_RECIPIENT]);
    const same = old.rows.find(r => email !== null && r.email?.toLowerCase() === email.toLowerCase());
    await tx.query(`DELETE FROM digest_destinations WHERE recipient = $1 AND type = 'email' AND id <> $2`, [OPERATOR_RECIPIENT, same ? Number(same.id) : 0]);
    if (email === null) return null;
    if (same) {
      await clearEmailBounces(tx, Number(same.id));
      await tx.query(`UPDATE digest_destinations SET email = $2, state = 'active', failures = 0, last_error = NULL, updated_at = now() WHERE id = $1`, [Number(same.id), email]);
      return Number(same.id);
    }
    const r = await tx.query<{ id: number | string }>(
      `INSERT INTO digest_destinations (recipient, type, email) VALUES ($1, 'email', $2) RETURNING id`, [OPERATOR_RECIPIENT, email]);
    return Number(r.rows[0]!.id);
  });
}

/**
 * The email transport's pause hook (provideEmailDestinationPause, registered
 * at boot): pause one email destination for an unsubscribe link or bounces.
 * `matches` (when given) must accept the address it sends to now, else
 * nothing changes.
 * True when it is paused now, already paused included; false when there is
 * no such email destination or the address is another. The person switches
 * it on again.
 */
export async function pauseEmailDestinationRow(
  engine: Pick<Engine, "query">, id: number, reason: EmailPauseReason, matches: RecipientCheck | null,
): Promise<boolean> {
  if (!Number.isSafeInteger(id) || id <= 0) return false;
  const r = await engine.query<{ address: string | null; state: DestinationState }>(
    `SELECT email AS address, state FROM digest_destinations WHERE id = $1 AND type = 'email'`,
    [id],
  );
  const row = r.rows[0];
  if (!row || !row.address) return false;
  if (matches !== null && !matches(row.address)) return false;
  if (row.state === "paused") return true;
  // The address is checked again in the update, so one changed meanwhile is not paused for the old one's link.
  // A bounce pause needs its count still there: switching it on again clears the count first, and wins.
  const u = await engine.query(
    `UPDATE digest_destinations d SET state = 'paused', last_error = $2, updated_at = now()
      WHERE d.id = $1 AND d.type = 'email'
        AND d.email = $3
        AND ($2 <> 'bouncing' OR EXISTS (SELECT 1 FROM email_bounces b WHERE b.destination_id = d.id AND b.paused_at IS NOT NULL))
      RETURNING d.id`,
    [id, reason, row.address],
  );
  return u.rows.length > 0;
}

/**
 * A send's outcome on its destination: a success clears the failures; a
 * permanent failure counts, and FAILURES_TO_FAIL in a row mark it failing.
 * A temporary or uncertain one only leaves its code for the person to see.
 * Email failures are not counted here: the email transport counts them
 * (recordEmailOutcome).
 */
export async function recordDestinationOutcome(
  engine: Pick<Engine, "query">, id: number, outcome: { ok: true } | { ok: false; code: string; permanent: boolean },
): Promise<void> {
  if (outcome.ok) {
    await engine.query(`UPDATE digest_destinations SET failures = 0, last_error = NULL, updated_at = now() WHERE id = $1 AND (failures > 0 OR last_error IS NOT NULL)`, [id]);
    return;
  }
  const code = /^[a-z0-9_]{1,40}$/.test(outcome.code) ? outcome.code : "send_failed";
  if (!outcome.permanent) {
    await engine.query(`UPDATE digest_destinations SET last_error = $2, updated_at = now() WHERE id = $1 AND state = 'active'`, [id, code]);
    return;
  }
  await engine.query(
    `UPDATE digest_destinations SET failures = failures + 1, last_error = $2,
            state = CASE WHEN state = 'active' AND failures + 1 >= $3 THEN 'failing' ELSE state END, updated_at = now()
      WHERE id = $1 AND type <> 'email'`,
    [id, code, FAILURES_TO_FAIL],
  );
}

// ---- item links ----

/** The base of every link: MEMRAIN_PUBLIC_URL when it is an https origin a browser can read; null otherwise (no links then). */
export function publicBase(env: NodeJS.ProcessEnv = process.env): string | null {
  let base = (env.MEMRAIN_PUBLIC_URL ?? "").trim();
  while (base.endsWith("/")) base = base.slice(0, -1);
  return /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(base) && URL.canParse(base) ? base : null;
}

/** One random reference per item: a pointer to the item, never a credential. */
export function newItemRefs(count: number): string[] {
  return Array.from({ length: count }, () => randomBytes(12).toString("base64url"));
}

/** Where the whole list lives: the admin. */
export function listUrl(base: string | null): string | null {
  return base === null ? null : `${base}/admin/`;
}

/** The item page of one reference, in the admin. */
export function itemUrl(base: string | null, ref: string): string | null {
  return base === null || !REF_RE.test(ref) ? null : `${base}/admin/#digest/item/${ref}`;
}

/**
 * The item a reference names: the delivery's person, its loop and its number.
 * Null for an unknown or malformed reference; the caller still checks the
 * person is the session's and the loop is in their write scope.
 * shortcut: scans the deliveries kept (30 days, a few rows per person a day) without an index; add a GIN index on
 * item_refs if digest_deliveries passes some 100,000 rows.
 */
export async function findItemRef(engine: Pick<Engine, "query">, ref: string): Promise<{ recipient: string; loopId: number; n: number } | null> {
  if (!REF_RE.test(ref)) return null;
  const r = await engine.query<{ recipient: string; loop_ids: unknown; item_refs: unknown }>(
    // An uncertain send may have arrived: its links work.
    // scope: operator-only the delivery that listed this reference; the caller matches its person to the session
    `SELECT recipient, loop_ids, item_refs FROM digest_deliveries
      WHERE $1 = ANY(item_refs) AND (state IN ('sent', 'sending') OR error = 'uncertain') ORDER BY day DESC LIMIT 1`,
    [ref],
  );
  const row = r.rows[0];
  if (!row) return null;
  const list = (raw: unknown): string[] => (Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? raw.replace(/[{}]/g, "").split(",").filter(Boolean) : []);
  const i = list(row.item_refs).indexOf(ref);
  const loopId = Number(list(row.loop_ids)[i]);
  if (i < 0 || !Number.isSafeInteger(loopId) || loopId <= 0) return null;
  return { recipient: row.recipient, loopId, n: i + 1 };
}
