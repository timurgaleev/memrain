/**
 * Linking a Telegram chat to a person (migration 209). One bot serves the
 * brain; each chat belongs to the member that linked it, or to the owner
 * (member NULL).
 *
 * A person asks Memrain for a link (/app for a member, /admin for the owner)
 * and gets `t.me/<bot>?start=<code>`: a single-use code that lives 10
 * minutes, stored only as its SHA-256. A new code spends the person's earlier
 * unused one, and a person gets at most MAX_CODES_PER_HOUR an hour. Sending
 * `/start <code>` to the bot redeems it (http/telegram-hook.ts): the chat is
 * held by that person but `unconfirmed`, and the bot sends a six-digit check
 * number to that chat. Nothing is answered or saved until the same person
 * confirms the chat in Memrain with that number (only its SHA-256 is kept;
 * MAX_CHECK_FAILURES wrong numbers remove the chat). So a code that leaks
 * (seen over a shoulder, pasted in the wrong place) gets its redeemer
 * nothing: the number went to the redeemer's chat, not to the real person,
 * who sees a chat they do not know and rejects it. A chat held back by
 * migration 209 has no number; only the owner confirms it, in /admin.
 *
 * Each linking gets a fresh link_id, which a queued message carries
 * (core/telegram/job.ts): a chat unlinked and linked again meanwhile, by
 * anyone, never gets the earlier message answered or saved.
 *
 * A chat belongs to one person at a time. A code redeemed in a chat another
 * person holds changes nothing (`chat_taken`), and the code is spent anyway;
 * the holder unlinks the chat first. An unconfirmed chat not confirmed in
 * time frees the chat (the maintenance cycle deletes it). A person may keep
 * several confirmed chats.
 *
 * A reply to a chat goes out under a send lease (store.ts insertLease).
 * While a lease of another linking is live, a /start in that chat and a
 * confirmation of it answer `busy`, and nothing is spent: they are tried
 * again once the send is done, so a reply never reaches the next holder.
 *
 * Each redemption and confirmation locks its own chat (and a redemption its
 * code) for a short transaction; two chats never wait for each other.
 */
import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { Engine } from "../engine/interface.ts";
import { chatBusy, chatLiveSql, lockChat, sha256Hex } from "./store.ts";

export const LINK_CODE_RE = /^mtl_[\w-]{32}$/;
export const LINK_TTL_MS = 10 * 60 * 1000;
export const CONFIRM_TTL_MS = 10 * 60 * 1000;
export const MAX_CODES_PER_HOUR = 5;
export const MAX_CHECK_FAILURES = 5;
const CHECK_RE = /^\d{6}$/;
/** The person's chats page in /app; a person keeps a handful of chats. */
export const PERSON_CHATS_MAX = 50;

/** Whether members may link their own chats; the admin switches it in /admin. */
export const MEMBER_LINK_KEY = "telegram.member_link";

/** Is member linking on? Unset or '1' is on; any other stored value, or an unreadable row, is off. */
export async function memberLinkOn(engine: Pick<Engine, "query">): Promise<boolean> {
  try {
    const r = await engine.query<{ value: string | null }>(`SELECT value FROM config WHERE key = $1`, [MEMBER_LINK_KEY]);
    const row = r.rows[0];
    return row === undefined || row.value?.trim() === "1";
  } catch {
    return false;
  }
}

/** A code's name on screen and in answers: the first characters of its stored SHA-256, which open nothing. */
const MARK_CHARS = 12;
export const linkMark = (code: string): string => sha256Hex(code).slice(0, MARK_CHARS);

/** The marks of this person's codes of the last hour that no longer work: opened in Telegram, or replaced by a newer one. */
export async function usedLinks(engine: Engine, memberId: string | null): Promise<string[]> {
  const r = await engine.query<{ mark: string }>(
    `SELECT left(code_hash, ${MARK_CHARS}) AS mark FROM telegram_link_codes
      WHERE member_id IS NOT DISTINCT FROM $1 AND used_at IS NOT NULL AND created_at > now() - interval '1 hour'`,
    [memberId],
  );
  return r.rows.map((row) => row.mark);
}

/** The bot's deep link that redeems `code`. */
export function deepLink(botUsername: string, code: string): string {
  return `https://t.me/${botUsername}?start=${code}`;
}

export class TelegramLinkError extends Error {
  constructor(readonly code: "rate_limited") {
    super(code);
    this.name = "TelegramLinkError";
  }
}

export interface PersonChat {
  chat_id: string;
  state: "unconfirmed" | "approved";
  label: string;
  requested_at: string;
  confirm_expires_at: string | null;
  approved_at: string | null;
  last_message_at: string | null;
}

/**
 * A fresh link code for `memberId` (null: the owner). Spends the person's
 * earlier unused code. Throws TelegramLinkError("rate_limited") past the
 * hourly limit.
 */
export async function issueLinkCode(engine: Engine, memberId: string | null): Promise<{ code: string; expiresAt: string }> {
  const code = `mtl_${randomBytes(24).toString("base64url")}`;
  return engine.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`memrain:telegram-codes:${memberId ?? ""}`]);
    const n = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM telegram_link_codes WHERE member_id IS NOT DISTINCT FROM $1 AND created_at > now() - interval '1 hour'`,
      [memberId],
    );
    if (Number(n.rows[0]?.n ?? 0) >= MAX_CODES_PER_HOUR) throw new TelegramLinkError("rate_limited");
    // Spent rather than deleted, so the hourly count still sees it.
    await tx.query(`UPDATE telegram_link_codes SET used_at = now() WHERE member_id IS NOT DISTINCT FROM $1 AND used_at IS NULL`, [memberId]);
    const r = await tx.query<{ expires_at: string }>(
      `INSERT INTO telegram_link_codes (code_hash, member_id, expires_at)
       VALUES ($1, $2, now() + ($3::bigint * interval '1 millisecond')) RETURNING expires_at::text AS expires_at`,
      [sha256Hex(code), memberId, LINK_TTL_MS],
    );
    return { code, expiresAt: new Date(r.rows[0]!.expires_at).toISOString() };
  });
}

export type Redeemed = { outcome: "unconfirmed"; check: string } | { outcome: "chat_taken" | "invalid" | "busy" };

/**
 * Redeem `/start <code>` sent from `chatId`. `invalid` for a code that is
 * unknown, used, expired, or whose member can no longer use Memrain: the bot
 * says nothing then. `busy` while a reply of an earlier linking of the chat
 * is still being sent: the code is not spent, and the same link works a few
 * seconds later. Otherwise the code is spent whatever the outcome. An
 * unconfirmed chat comes with the check number the bot sends to it.
 */
export async function redeemLinkCode(engine: Engine, code: string, chatId: string, label: string): Promise<Redeemed> {
  if (!LINK_CODE_RE.test(code)) return { outcome: "invalid" };
  const check = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const linkId = randomBytes(16).toString("hex");
  const codeHash = sha256Hex(code);
  return engine.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`memrain:telegram-code:${codeHash}`]);
    const r = await tx.query<{ member_id: string | null; live: boolean }>(
      `SELECT member_id, (used_at IS NULL AND expires_at > now()) AS live FROM telegram_link_codes WHERE code_hash = $1 FOR UPDATE`,
      [codeHash],
    );
    const row = r.rows[0];
    if (!row || !row.live) return { outcome: "invalid" };
    const spend = () => tx.query(`UPDATE telegram_link_codes SET used_at = now() WHERE code_hash = $1`, [codeHash]);
    const memberId = row.member_id;
    if (memberId !== null) {
      const m = await tx.query<{ ok: boolean }>(
        `SELECT (status = 'enabled' AND personal_source_id IS NOT NULL) AS ok FROM members WHERE id = $1`,
        [memberId],
      );
      if (m.rows[0]?.ok !== true) {
        await spend();
        return { outcome: "invalid" };
      }
    }
    await lockChat(tx, chatId);
    // An unconfirmed chat past its confirm time frees the chat; the cycle would delete it anyway.
    await tx.query(`DELETE FROM telegram_chats WHERE chat_id = $1::bigint AND NOT ${chatLiveSql()}`, [chatId]);
    const held = await tx.query<{ member_id: string | null }>(`SELECT member_id FROM telegram_chats WHERE chat_id = $1::bigint FOR UPDATE`, [chatId]);
    if (held.rows[0] && held.rows[0].member_id !== memberId) {
      await spend();
      return { outcome: "chat_taken" };
    }
    if (await chatBusy(tx, chatId, null)) return { outcome: "busy" };
    await spend();
    if (held.rows[0]) {
      // The holder linking the same chat again: a new linking that waits for a fresh confirmation, its thread kept.
      await tx.query(
        `UPDATE telegram_chats SET state = 'unconfirmed', approved_at = NULL, label = $2, requested_at = now(),
                confirm_expires_at = now() + ($3::bigint * interval '1 millisecond'),
                link_id = $4, check_hash = $5, check_failures = 0
          WHERE chat_id = $1::bigint`,
        [chatId, label, CONFIRM_TTL_MS, linkId, sha256Hex(check)],
      );
    } else {
      await tx.query(
        `INSERT INTO telegram_chats (chat_id, state, label, member_id, confirm_expires_at, link_id, check_hash)
         VALUES ($1::bigint, 'unconfirmed', $2, $3, now() + ($4::bigint * interval '1 millisecond'), $5, $6)`,
        [chatId, label, memberId, CONFIRM_TTL_MS, linkId, sha256Hex(check)],
      );
    }
    return { outcome: "unconfirmed", check };
  });
}

export type Confirmed = "approved" | "unknown" | "chat_taken" | "check_required" | "wrong_check" | "busy";

/**
 * Confirm the person's own unconfirmed chat with the check number the bot sent
 * to it. `unknown` when the person holds no such live chat; `chat_taken` when
 * someone else holds it (the admin's view; a member's route answers that as
 * unknown); `check_required` without a well-formed number; `wrong_check` for
 * another number, the MAX_CHECK_FAILURES-th of which removes the chat. A chat
 * held back by migration 209 has no number and is confirmed by the owner
 * alone, without one (the admin route's passkey step-up is the check then).
 * `busy` while a send of an earlier linking of the chat is in flight; nothing
 * is counted, and the same number works a few seconds later.
 */
export async function confirmChat(engine: Engine, memberId: string | null, chatId: string, check: string | null): Promise<Confirmed> {
  return engine.transaction(async (tx) => {
    await lockChat(tx, chatId);
    const r = await tx.query<{ member_id: string | null; state: string; check_hash: string | null; check_failures: number; link_id: string; live: boolean }>(
      `SELECT member_id, state, check_hash, check_failures, link_id, ${chatLiveSql()} AS live FROM telegram_chats WHERE chat_id = $1::bigint FOR UPDATE`,
      [chatId],
    );
    const row = r.rows[0];
    if (!row || !row.live) return "unknown";
    if (row.member_id !== memberId) return "chat_taken";
    if (row.state !== "unconfirmed") return "unknown";
    if (await chatBusy(tx, chatId, row.link_id)) return "busy";
    if (row.check_hash === null) {
      if (memberId !== null) return "unknown";
    } else {
      if (check === null || !CHECK_RE.test(check)) return "check_required";
      if (!timingSafeEqual(Buffer.from(sha256Hex(check), "hex"), Buffer.from(row.check_hash, "hex"))) {
        if (Number(row.check_failures) + 1 >= MAX_CHECK_FAILURES) {
          await tx.query(`DELETE FROM telegram_chats WHERE chat_id = $1::bigint`, [chatId]);
        } else {
          await tx.query(`UPDATE telegram_chats SET check_failures = check_failures + 1 WHERE chat_id = $1::bigint`, [chatId]);
        }
        return "wrong_check";
      }
    }
    await tx.query(
      `UPDATE telegram_chats SET state = 'approved', approved_at = now(), confirm_expires_at = NULL, check_hash = NULL, check_failures = 0
        WHERE chat_id = $1::bigint`,
      [chatId],
    );
    return "approved";
  });
}

/** Delete the person's own unconfirmed chat; false when there is none. */
export async function rejectChat(engine: Engine, memberId: string | null, chatId: string): Promise<boolean> {
  const r = await engine.query(
    `DELETE FROM telegram_chats WHERE chat_id = $1::bigint AND member_id IS NOT DISTINCT FROM $2 AND state = 'unconfirmed' RETURNING chat_id`,
    [chatId, memberId],
  );
  return r.rows.length > 0;
}

/** Remove one of the person's own chats, in any state; their other chats stay. */
export async function unlinkChat(engine: Engine, memberId: string | null, chatId: string): Promise<boolean> {
  // A send in flight keeps its lease: a relink waits for it (redeemLinkCode).
  const r = await engine.query(
    `DELETE FROM telegram_chats WHERE chat_id = $1::bigint AND member_id IS NOT DISTINCT FROM $2 RETURNING chat_id`,
    [chatId, memberId],
  );
  return r.rows.length > 0;
}

/** The person's own live chats, unconfirmed first, at most PERSON_CHATS_MAX. */
export async function listPersonChats(engine: Engine, memberId: string | null): Promise<PersonChat[]> {
  const r = await engine.query<PersonChat>(
    `SELECT chat_id::text AS chat_id, state, label, requested_at::text AS requested_at, confirm_expires_at::text AS confirm_expires_at,
            approved_at::text AS approved_at, last_message_at::text AS last_message_at
       FROM telegram_chats WHERE member_id IS NOT DISTINCT FROM $1 AND ${chatLiveSql()}
      ORDER BY state DESC, chat_id
      LIMIT $2`,
    [memberId, PERSON_CHATS_MAX],
  );
  return r.rows;
}
