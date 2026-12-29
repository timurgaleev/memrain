/**
 * The Telegram channel's state (migration 205): the bot, its chats, and the
 * updates already taken.
 *
 * The bot token is sealed by the connector vault under the KEK
 * (core/connectors/vault.ts) and opened only to call Telegram. The webhook's
 * path token and `secret_token` are stored as SHA-256 only: Telegram sends
 * both back on every update, and each is compared in constant time.
 *
 * Chats: each belongs to one person, the member that linked it or the owner
 * (member_id NULL); linking and confirming live in link.ts. Only an approved
 * chat is ever answered, and only the owner's approved chats get
 * notifications.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Engine } from "../engine/interface.ts";
import { loadKek, seal, telegramBotTokenAad, unseal, VaultError, type Kek } from "../connectors/vault.ts";
import { OWNER_DIGEST_KEY, OWNER_DIGEST_SQL } from "../digest/daemon.ts";
import { sendFailure } from "./api.ts";

const PATH_PREFIX = "mtg_";
/** A path segment must look like one before anything is hashed against it. */
export const PATH_TOKEN_RE = /^mtg_[\w-]{43}$/;
export const CHAT_ID_RE = /^-?\d{1,16}$/;
const UPDATE_RETENTION = "14 days";

export class TelegramStateError extends Error {
  constructor(readonly code: "vault_unavailable" | "no_token" | "token_unreadable" | "unknown_chat" | "not_connected") {
    super(code);
    this.name = "TelegramStateError";
  }
}

export function sha256Hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

/** A fresh webhook path token and secret_token, with the hashes kept of them. */
export function newHookSecrets(): { pathToken: string; secretToken: string; pathHash: string; secretHash: string } {
  const pathToken = `${PATH_PREFIX}${randomBytes(32).toString("base64url")}`;
  // Telegram allows 1-256 of [A-Za-z0-9_-]; 32 bytes of base64url is 43 of them.
  const secretToken = randomBytes(32).toString("base64url");
  return { pathToken, secretToken, pathHash: sha256Hex(pathToken), secretHash: sha256Hex(secretToken) };
}

function requireKek(env: NodeJS.ProcessEnv): Kek {
  const load = loadKek(env);
  if (load.kek === null) throw new TelegramStateError("vault_unavailable");
  return load.kek;
}

export interface BotStatus {
  configured: boolean;
  bot_username: string | null;
  enabled: boolean;
  notify: boolean;
  connected: boolean;
  connected_at: string | null;
  last_update_at: string | null;
  last_error: string | null;
}

const NO_BOT: BotStatus = {
  configured: false, bot_username: null, enabled: false, notify: false, connected: false,
  connected_at: null, last_update_at: null, last_error: null,
};

export async function botStatus(engine: Engine): Promise<BotStatus> {
  const r = await engine.query<{
    bot_username: string | null; enabled: boolean; notify: boolean; connected_at: string | null;
    last_update_at: string | null; last_error: string | null;
  }>(
    `SELECT bot_username, enabled, notify, connected_at::text AS connected_at,
            last_update_at::text AS last_update_at, last_error
       FROM telegram_bot WHERE id = 1`,
  );
  const row = r.rows[0];
  if (!row) return NO_BOT;
  return { configured: true, ...row, connected: row.connected_at !== null };
}

/**
 * Seal and store a bot token. A different token drops the connection: the
 * webhook belongs to the bot it was set on. A token for another bot also
 * clears the chats approved for the old one.
 */
export async function saveBotToken(engine: Engine, token: string, username: string | null, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const kek = requireKek(env);
  const sealed = seal(kek, token, telegramBotTokenAad(kek.id));
  const botId = token.slice(0, token.indexOf(":"));
  await engine.transaction(async (tx) => {
    const prev = await tx.query<{ bot_id: string }>(`SELECT bot_id::text AS bot_id FROM telegram_bot WHERE id = 1 FOR UPDATE`);
    if (prev.rows[0] && prev.rows[0].bot_id !== botId) await tx.query(`DELETE FROM telegram_chats`);
    await tx.query(
      `INSERT INTO telegram_bot (id, token_kek_id, token_nonce, token_ciphertext, bot_id, bot_username, owner_digest)
       VALUES (1, $1, $2, $3, $4::bigint, $5, ${OWNER_DIGEST_SQL})
       ON CONFLICT (id) DO UPDATE
         SET token_kek_id = EXCLUDED.token_kek_id, token_nonce = EXCLUDED.token_nonce,
             token_ciphertext = EXCLUDED.token_ciphertext, bot_id = EXCLUDED.bot_id, bot_username = EXCLUDED.bot_username,
             path_hash = NULL, secret_hash = NULL, connected_at = NULL, last_error = NULL, updated_at = now()`,
      [sealed.kek_id, sealed.nonce, sealed.ciphertext, botId, username],
    );
    // The row holds the owner's digest switch from now on.
    await tx.query(`DELETE FROM config WHERE key = $1`, [OWNER_DIGEST_KEY]);
  });
  forgetHookCredentials(engine);
}

/** The bot token, opened with the loaded KEK. Throws TelegramStateError. */
export async function loadBotToken(engine: Engine, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const r = await engine.query<{ token_kek_id: string; token_nonce: string; token_ciphertext: string }>(
    `SELECT token_kek_id, token_nonce, token_ciphertext FROM telegram_bot WHERE id = 1`,
  );
  const row = r.rows[0];
  if (!row) throw new TelegramStateError("no_token");
  const kek = requireKek(env);
  try {
    return unseal(kek, { kek_id: row.token_kek_id, nonce: row.token_nonce, ciphertext: row.token_ciphertext }, telegramBotTokenAad(row.token_kek_id));
  } catch (e) {
    if (e instanceof VaultError) throw new TelegramStateError("token_unreadable");
    throw e;
  }
}

/** Delete the token and every chat approved or waiting for it. */
export async function forgetBot(engine: Engine): Promise<void> {
  await engine.transaction(async (tx) => {
    await tx.query(`DELETE FROM telegram_chats`);
    // The owner's digest switch outlives the bot: the digest may go by email or to a channel.
    await tx.query(
      `INSERT INTO config (key, value, updated_at) SELECT $1, owner_digest::text, now() FROM telegram_bot WHERE id = 1
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [OWNER_DIGEST_KEY]);
    await tx.query(`DELETE FROM telegram_bot WHERE id = 1`);
  });
  forgetHookCredentials(engine);
}

export async function setBotSwitches(engine: Engine, s: { enabled?: boolean; notify?: boolean }): Promise<boolean> {
  const r = await engine.query(
    `UPDATE telegram_bot SET enabled = COALESCE($1, enabled), notify = COALESCE($2, notify), updated_at = now()
      WHERE id = 1 RETURNING id`,
    [s.enabled ?? null, s.notify ?? null],
  );
  forgetHookCredentials(engine);
  return r.rows.length > 0;
}

export async function markConnected(engine: Engine, pathHash: string, secretHash: string): Promise<void> {
  await engine.query(
    `UPDATE telegram_bot SET path_hash = $1, secret_hash = $2, connected_at = now(), last_error = NULL,
            hook_state = NULL, hook_checked_at = NULL, updated_at = now()
      WHERE id = 1`,
    [pathHash, secretHash],
  );
  forgetHookCredentials(engine);
}

export async function markDisconnected(engine: Engine): Promise<void> {
  await engine.query(
    `UPDATE telegram_bot SET path_hash = NULL, secret_hash = NULL, connected_at = NULL, hook_state = NULL, hook_checked_at = NULL,
            updated_at = now() WHERE id = 1`,
  );
  forgetHookCredentials(engine);
}

export async function recordBotError(engine: Engine, code: string | null): Promise<void> {
  const safe = code !== null && /^[a-z0-9_]{1,40}$/.test(code) ? code : code === null ? null : "telegram_failed";
  await engine.query(`UPDATE telegram_bot SET last_error = $1, updated_at = now() WHERE id = 1`, [safe]).catch(() => {});
}

const ZERO_HASH = Buffer.alloc(32);

function sameHash(stored: string | null, given: string): boolean {
  const g = Buffer.from(given, "hex");
  const s = stored !== null && /^[0-9a-f]{64}$/.test(stored) ? Buffer.from(stored, "hex") : ZERO_HASH;
  // Always compare, so a missing row costs what a mismatch costs.
  return timingSafeEqual(s, g) && stored !== null;
}

/** The secret_token newHookSecrets makes: 43 characters of base64url. */
const SECRET_TOKEN_RE = /^[\w-]{43}$/;
/** How long the hook trusts its copy of the bot's credential hashes; this process drops it on every change. */
const HOOK_CREDENTIALS_TTL_MS = 10_000;

interface HookRow { path_hash: string | null; secret_hash: string | null; enabled: boolean }
const hookRows = new WeakMap<Engine, { at: number; row: Promise<HookRow | null> }>();
const credentialsKey = (engine: Engine): Engine => engine.root ?? engine;

/** Drop the hook's copy of the credential hashes; every change to the bot row calls it. */
export function forgetHookCredentials(engine: Engine): void {
  hookRows.delete(credentialsKey(engine));
}

function hookRow(engine: Engine): Promise<HookRow | null> {
  const key = credentialsKey(engine);
  const cached = hookRows.get(key);
  if (cached && Date.now() - cached.at < HOOK_CREDENTIALS_TTL_MS) return cached.row;
  const row = engine.query<HookRow>(
    // scope: operator-only the bot's own connection row
    `SELECT path_hash, secret_hash, enabled FROM telegram_bot WHERE id = 1`,
  ).then((r) => r.rows[0] ?? null);
  hookRows.set(key, { at: Date.now(), row });
  row.catch(() => hookRows.delete(key));
  return row;
}

/**
 * Whether an inbound request carries both credentials. A path token or
 * secret header not shaped like ours is refused before anything is looked
 * up; the rest are hashed and compared, each on its own and in constant
 * time, against the bot row's hashes, which the hook keeps in memory for
 * HOOK_CREDENTIALS_TTL_MS (another process's change is seen within that).
 * Either failing is the same answer.
 */
export async function verifyHookCredentials(
  engine: Engine,
  pathToken: string,
  secretHeader: string | null,
): Promise<{ enabled: boolean } | null> {
  if (!PATH_TOKEN_RE.test(pathToken) || secretHeader === null || !SECRET_TOKEN_RE.test(secretHeader)) return null;
  const row = await hookRow(engine);
  const pathOk = sameHash(row?.path_hash ?? null, sha256Hex(pathToken));
  const secretOk = sameHash(row?.secret_hash ?? null, sha256Hex(secretHeader));
  if (!row || !pathOk || !secretOk) return null;
  return { enabled: row.enabled };
}

/** The stored hash of the webhook path token, or null while not connected. */
export async function storedPathHash(engine: Engine): Promise<string | null> {
  const r = await engine.query<{ path_hash: string | null }>(`SELECT path_hash FROM telegram_bot WHERE id = 1`);
  return r.rows[0]?.path_hash ?? null;
}

export async function touchLastUpdate(engine: Engine): Promise<void> {
  await engine.query(
    `UPDATE telegram_bot SET last_update_at = now()
      WHERE id = 1 AND (last_update_at IS NULL OR last_update_at < now() - interval '1 minute')`,
  ).catch(() => {});
}

// ---- chats ----

export interface ChatRow {
  chat_id: string;
  state: "unconfirmed" | "approved";
  /** The member that linked the chat; null for the owner. */
  member_id: string | null;
  member_name: string | null;
  label: string;
  requested_at: string;
  confirm_expires_at: string | null;
  approved_at: string | null;
  last_message_at: string | null;
  /** Names this linking of the chat; the admin unlinks a member's chat by it. */
  link_id: string;
  /** An unconfirmed chat held back by migration 209: it has no check number, and only the owner confirms it. */
  legacy: boolean;
}

/** A sender label fit to show: no control characters, at most 64 characters. */
export function chatLabel(from: unknown): string {
  const f = (from ?? {}) as { username?: unknown; first_name?: unknown };
  const raw = typeof f.username === "string" && f.username !== "" ? `@${f.username}` : typeof f.first_name === "string" ? f.first_name : "";
  return [...raw.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").trim()].slice(0, 64).join("");
}

/** SQL: the chat is not an unconfirmed one past its confirm time (the cycle deletes those; legacy ones have none). */
export const chatLiveSql = (alias = ""): string =>
  `(${alias}state <> 'unconfirmed' OR ${alias}confirm_expires_at IS NULL OR ${alias}confirm_expires_at > now())`;

export const CHATS_PAGE_DEFAULT = 100;
export const CHATS_PAGE_MAX = 200;
const CHATS_CURSOR_RE = /^([01]):(-?\d{1,16})$/;

export interface ChatsPage {
  chats: ChatRow[];
  /** Every live chat, not only this page. */
  total: number;
  /** Pass back as `cursor` for the next page; null on the last one. */
  next_cursor: string | null;
}

/**
 * One page of the live chats, the owner's first, then by chat id. `cursor`
 * is the previous page's `next_cursor`; an unreadable one starts over.
 */
export async function listChats(engine: Engine, opts: { limit?: number; cursor?: string | null } = {}): Promise<ChatsPage> {
  const limit = Math.min(Math.max(1, Math.trunc(opts.limit ?? CHATS_PAGE_DEFAULT)), CHATS_PAGE_MAX);
  const at = CHATS_CURSOR_RE.exec(opts.cursor ?? "");
  const r = await engine.query<ChatRow & { grp: number }>(
    `SELECT c.chat_id::text AS chat_id, c.state, c.member_id, m.display_name AS member_name, c.label,
            c.requested_at::text AS requested_at, c.confirm_expires_at::text AS confirm_expires_at,
            c.approved_at::text AS approved_at, c.last_message_at::text AS last_message_at, c.link_id,
            (c.state = 'unconfirmed' AND c.check_hash IS NULL) AS legacy, (c.member_id IS NOT NULL)::int AS grp
       FROM telegram_chats c LEFT JOIN members m ON m.id = c.member_id
      WHERE ${chatLiveSql("c.")}
        AND ($1::int IS NULL OR ((c.member_id IS NOT NULL)::int, c.chat_id) > ($1::int, $2::bigint))
      ORDER BY (c.member_id IS NOT NULL)::int, c.chat_id
      LIMIT $3`,
    [at ? Number(at[1]) : null, at ? at[2] : null, limit + 1],
  );
  const total = await engine.query<{ n: number }>(`SELECT count(*)::int AS n FROM telegram_chats WHERE ${chatLiveSql()}`);
  const rows = r.rows.slice(0, limit);
  const last = rows.at(-1);
  return {
    chats: rows.map(({ grp: _grp, ...c }) => c),
    total: Number(total.rows[0]?.n ?? 0),
    next_cursor: r.rows.length > limit && last ? `${last.grp}:${last.chat_id}` : null,
  };
}

/**
 * The maintenance cycle's Telegram purge, in bounded batches: unconfirmed
 * chats past their confirm time, link codes past the day the hourly limit
 * and the audit need them, send leases run out, and update ids past their
 * 14 days (telegram_updates_received_idx).
 */
export async function purgeTelegram(
  engine: Pick<Engine, "query">, batch = 1000,
): Promise<{ chats: number; codes: number; leases: number; updates: number }> {
  const chats = await engine.query(
    `DELETE FROM telegram_chats WHERE chat_id IN (
       SELECT chat_id FROM telegram_chats WHERE state = 'unconfirmed' AND confirm_expires_at <= now() LIMIT $1) RETURNING 1`,
    [batch],
  );
  const codes = await engine.query(
    `DELETE FROM telegram_link_codes WHERE code_hash IN (
       SELECT code_hash FROM telegram_link_codes WHERE created_at < now() - interval '1 day' LIMIT $1) RETURNING 1`,
    [batch],
  );
  const leases = await engine.query(
    `DELETE FROM telegram_send_leases WHERE id IN (SELECT id FROM telegram_send_leases WHERE expires_at < now() LIMIT $1) RETURNING 1`,
    [batch],
  );
  const updates = await engine.query(
    `DELETE FROM telegram_updates WHERE update_id IN (
       SELECT update_id FROM telegram_updates WHERE received_at < now() - interval '${UPDATE_RETENTION}' LIMIT $1) RETURNING 1`,
    [batch],
  );
  return { chats: chats.rows.length, codes: codes.rows.length, leases: leases.rows.length, updates: updates.rows.length };
}

export type ChatState =
  | { state: "approved"; threadId: string | null; memberId: string | null; linkId: string }
  | { state: "unconfirmed" | "none" };

/** The chat's state, and for an approved chat its thread, the person holding it and the linking it is on. */
export async function chatState(engine: Engine, chatId: string): Promise<ChatState> {
  const r = await engine.query<{ state: string; thread_id: string | null; member_id: string | null; link_id: string }>(
    `SELECT state, thread_id, member_id, link_id FROM telegram_chats WHERE chat_id = $1::bigint`,
    [chatId],
  );
  const row = r.rows[0];
  if (row?.state === "approved") return { state: "approved", threadId: row.thread_id, memberId: row.member_id, linkId: row.link_id };
  return { state: row ? "unconfirmed" : "none" };
}

/**
 * Whether the person holding a chat may still use it: always for the owner,
 * for a member only while enabled and with a personal source.
 */
export async function chatHolderLive(engine: Pick<Engine, "query">, memberId: string | null): Promise<boolean> {
  if (memberId === null) return true;
  const r = await engine.query<{ ok: boolean }>(
    `SELECT (status = 'enabled' AND personal_source_id IS NOT NULL) AS ok FROM members WHERE id = $1`,
    [memberId],
  );
  return r.rows[0]?.ok === true;
}

/**
 * How long a send whose outcome is not known (a timeout, a network error, a
 * 5xx, a crash) keeps the chat from moving to another linking: Telegram may
 * still deliver it. A send that ends with a definite answer drops its lease
 * at once (dropSendLease).
 */
export const UNCERTAIN_SEND_MS = 10 * 60_000;
/** The clock leases are dated by; a test moves it. */
export const leaseClock = { now: (): number => Date.now() };

/** How long one Telegram send may take. */
export const TELEGRAM_SEND_TIMEOUT_MS = 10_000;

/**
 * Whether a send ended with a definite answer from Telegram: it took the
 * message, or refused it with a 4xx. A timeout, a network error, a 5xx or an
 * unreadable answer may still have been delivered.
 */
export function sendSettled(error: unknown): boolean {
  return error === null || sendFailure(error) !== "uncertain";
}

/**
 * Serialise the short transactions about one chat (taking a send lease, a
 * redemption, a confirmation) and nothing else: two chats never wait for
 * each other.
 */
export async function lockChat(tx: Pick<Engine, "query">, chatId: string): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`memrain:telegram-chat:${chatId}`]);
}

/**
 * Whether a send of another linking of the chat may still be delivered: a
 * lease not expired whose link id is not `linkId` (null: any lease). A
 * /start or a confirmation waits for it, so the reply never reaches the next
 * holding. Call under lockChat.
 */
export async function chatBusy(tx: Pick<Engine, "query">, chatId: string, linkId: string | null): Promise<boolean> {
  const r = await tx.query(
    `SELECT 1 FROM telegram_send_leases
      WHERE chat_id = $1::bigint AND expires_at > to_timestamp($3::double precision / 1000) AND link_id IS DISTINCT FROM $2 LIMIT 1`,
    [chatId, linkId, leaseClock.now()],
  );
  return r.rows.length > 0;
}

/**
 * Take a lease for one send to `chatId`: in a short transaction under the
 * chat's lock, `allowed` checks the chat is still where the message is going,
 * then the lease is recorded under the chat's current link id, for
 * UNCERTAIN_SEND_MS. No transaction or row lock is held while Telegram
 * answers. The caller drops the lease once Telegram answered definitely
 * (sendSettled); otherwise it runs out. Null when `allowed` refuses.
 */
export async function takeSendLease(
  engine: Engine, chatId: string, allowed: (tx: Engine) => Promise<boolean>,
): Promise<string | null> {
  return engine.transaction(async (tx) => {
    await lockChat(tx, chatId);
    if (!(await allowed(tx))) return null;
    const r = await tx.query<{ id: string }>(
      `INSERT INTO telegram_send_leases (chat_id, link_id, expires_at)
       SELECT chat_id, link_id, to_timestamp($2::double precision / 1000) FROM telegram_chats WHERE chat_id = $1::bigint
       RETURNING id::text AS id`,
      [chatId, leaseClock.now() + UNCERTAIN_SEND_MS],
    );
    return r.rows[0]?.id ?? null;
  });
}

/** Keep a send's lease until at least `untilMs` (a reply waiting out a 429 holds its chat). */
export async function extendSendLease(engine: Engine, id: string, untilMs: number): Promise<void> {
  await engine.query(
    `UPDATE telegram_send_leases SET expires_at = GREATEST(expires_at, to_timestamp($2::double precision / 1000)) WHERE id = $1::bigint`,
    [id, untilMs],
  );
}

/** End a send's lease after a definite answer; one that cannot be deleted now runs out on its own. */
export async function dropSendLease(engine: Engine, id: string): Promise<void> {
  await engine.query(`DELETE FROM telegram_send_leases WHERE id = $1::bigint`, [id]).catch(() => {});
}

/** Revoke a chat, whoever holds it (the admin's unlink), by its chat id or by its link id. A send in flight keeps its lease. */
export async function removeChat(engine: Engine, chat: { chatId: string } | { linkId: string }): Promise<void> {
  const r = "chatId" in chat
    ? await engine.query(`DELETE FROM telegram_chats WHERE chat_id = $1::bigint RETURNING chat_id`, [chat.chatId])
    : await engine.query(`DELETE FROM telegram_chats WHERE link_id = $1 RETURNING chat_id`, [chat.linkId]);
  if (r.rows.length === 0) throw new TelegramStateError("unknown_chat");
}

export async function approvedChatIds(engine: Engine): Promise<string[]> {
  const r = await engine.query<{ chat_id: string }>(
    `SELECT chat_id::text AS chat_id FROM telegram_chats WHERE state = 'approved' AND member_id IS NULL ORDER BY chat_id`,
  );
  return r.rows.map((row) => row.chat_id);
}

export async function setChatThread(engine: Engine, chatId: string, threadId: string): Promise<void> {
  await engine.query(
    `UPDATE telegram_chats SET thread_id = $2, last_message_at = now() WHERE chat_id = $1::bigint AND state = 'approved'`,
    [chatId, threadId],
  );
}

// ---- updates ----

/** Take an update id once. False when it was taken before (a re-delivery). The cycle clears old ids (purgeTelegram). */
export async function claimUpdate(engine: Engine, updateId: number): Promise<boolean> {
  const r = await engine.query(
    `INSERT INTO telegram_updates (update_id) VALUES ($1) ON CONFLICT (update_id) DO NOTHING RETURNING update_id`,
    [updateId],
  );
  return r.rows.length > 0;
}

/** Whether an update id was taken already; reads only. */
export async function updateSeen(engine: Engine, updateId: number): Promise<boolean> {
  return (await engine.query(`SELECT 1 FROM telegram_updates WHERE update_id = $1`, [updateId])).rows.length > 0;
}

export async function releaseUpdate(engine: Engine, updateId: number): Promise<void> {
  await engine.query(`DELETE FROM telegram_updates WHERE update_id = $1 AND state = 'received'`, [updateId]).catch(() => {});
}

export type UpdateState = "received" | "queued" | "answering" | "answered" | "failed" | "dropped";

/** Move a just-taken update to `queued`, unless its job already moved it further. */
export async function markQueued(engine: Engine, updateId: number): Promise<void> {
  await engine.query(`UPDATE telegram_updates SET state = 'queued' WHERE update_id = $1 AND state = 'received'`, [updateId]);
}

/**
 * Claim the one chat turn an update gets. False when a run already started
 * one (it may have spent), so a retry must not start another.
 */
export async function claimAnswer(engine: Engine, updateId: number): Promise<boolean> {
  const r = await engine.query(
    `INSERT INTO telegram_updates (update_id, state) VALUES ($1, 'answering')
     ON CONFLICT (update_id) DO UPDATE SET state = 'answering'
       WHERE telegram_updates.state IN ('received', 'queued')
     RETURNING update_id`,
    [updateId],
  );
  return r.rows.length > 0;
}

/** Set an update's state; a reply waiting out a 429 (holdPendingReply) is cleared with it. */
export async function setUpdateState(engine: Engine, updateId: number, state: UpdateState): Promise<void> {
  await engine.query(
    `INSERT INTO telegram_updates (update_id, state) VALUES ($1, $2)
     ON CONFLICT (update_id) DO UPDATE SET state = EXCLUDED.state, pending_reply = NULL, pending_lease = NULL`,
    [updateId, state],
  );
}

/** Keep a reply Telegram rate limited, and the lease holding its chat, until the job runs again. */
export async function holdPendingReply(engine: Engine, updateId: number, text: string, lease: string): Promise<void> {
  await engine.query(`UPDATE telegram_updates SET pending_reply = $2, pending_lease = $3::bigint WHERE update_id = $1`, [updateId, text, lease]);
}

/** The reply waiting to be sent for an update, with its lease; null when none waits. */
export async function pendingReply(engine: Engine, updateId: number): Promise<{ text: string; lease: string | null } | null> {
  const r = await engine.query<{ pending_reply: string | null; pending_lease: string | null }>(
    `SELECT pending_reply, pending_lease::text AS pending_lease FROM telegram_updates WHERE update_id = $1`,
    [updateId],
  );
  const row = r.rows[0];
  return row?.pending_reply != null ? { text: row.pending_reply, lease: row.pending_lease } : null;
}

export async function updateState(engine: Engine, updateId: number): Promise<UpdateState | null> {
  const r = await engine.query<{ state: UpdateState }>(`SELECT state FROM telegram_updates WHERE update_id = $1`, [updateId]);
  return r.rows[0]?.state ?? null;
}

/**
 * Whether notifications go to Telegram right now: a bot with notifications
 * ticked, connected, a usable KEK, and at least one of the owner's confirmed chats.
 */
export async function telegramNotifyOn(engine: Engine, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (loadKek(env).kek === null) return false;
  const r = await engine.query<{ active: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM telegram_bot WHERE id = 1 AND notify AND connected_at IS NOT NULL)
        AND EXISTS (SELECT 1 FROM telegram_chats WHERE state = 'approved' AND member_id IS NULL) AS active`,
  );
  return r.rows[0]?.active === true;
}
