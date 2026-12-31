/**
 * The `telegram_update` job: one text message from an approved chat, handled
 * for the person who holds that chat (core/telegram/link.ts): a member, or the
 * owner.
 *
 * A question is answered by that person's own chat engine
 * (core/chat/chat-service.ts), exactly as their Ask answers it: a member
 * reads her personal source and her groups' sources, the owner reads as the
 * admin's Ask does; the per-answer and daily spend caps of their own spend
 * id; their own history (one thread per Telegram chat); and a model with no
 * tools, so nothing written in Telegram can make it change anything. Anything
 * else is a note, saved into that person's own space through the page_put
 * dispatch (writeTelegramNote) with the write gate, secret scan and
 * quarantine any write gets. What is a question is classifyTelegramMessage's
 * call.
 *
 * The chat must still be on the linking the message arrived on (the same
 * holder and link id, core/telegram/link.ts): a chat unlinked and linked
 * again meanwhile, by anyone, never gets the old message answered or saved.
 * That, and the member's status, are checked before anything is claimed,
 * again before the model call or the write, and before every send attempt of
 * the reply, so a chat revoked or moved, a member disabled, or a bot
 * disconnected or replaced, while an answer was being written or during a
 * retry wait, gets nothing.
 *
 * One run works on an update at a time (store.ts holdUpdate): it holds the
 * update from its first read to its end, every write is made in a transaction
 * that holds it too, and a second run waits in the queue without using a
 * retry. A run that finds its hold gone writes and sends nothing more.
 *
 * What a run saves carries the reply that tells of it, so the run after a
 * crash sends that reply and does nothing twice. A question gets one chat
 * turn: it is marked (`answering`) before the turn starts, and a later run
 * that finds the mark but no answer (a crash or shutdown mid-turn) sends a
 * short "try again" instead of spending a second answer. A note's page is
 * named by the update id and only ever created, so whatever its writer changed
 * since stays. A process that dies after Telegram took a reply and before that
 * was saved leaves open whether it arrived: the next run sends it once more.
 * Otherwise a reply is retried as sendReply says by what the failure tells
 * about delivery, then the update is marked failed. An update already
 * answered, failed or dropped is skipped.
 *
 * A plain message (no command, not forwarded) is read by the utility model
 * first (intent.ts): a question, a note, or feedback on the morning digest's
 * items, in any language; on a model error it falls back to the rule (a
 * question ends in ?). Digest feedback and the digest's buttons change loops
 * only as actions.ts allows. A question that replies to a bot message gets
 * that message as context for the chat engine, which still has no tools.
 *
 * Errors and logs carry codes only, never the message, the answer or the token.
 */
import type { Storage } from "../storage.ts";
import type { Engine } from "../engine/interface.ts";
import type { FetchFn } from "../connectors/client.ts";
import { registerHandler } from "../jobs/handlers.ts";
import { TELEGRAM_UPDATE_JOB_KIND } from "../jobs/kinds.ts";
import { DeferJobError, UnrecoverableJobError } from "../jobs/types.ts";
import type { AuthInfo } from "../auth-info.ts";
import { ChatError, operatorOwner, runChatTurn, type ChatCtx } from "../chat/chat-service.ts";
import { chatOwnerAccess, isolatedChatOwner, memberChatOwnerFor, type ChatOwnerAccess } from "../chat/chat-access.ts";
import { getChatThread, OPERATOR_CHAT_OWNER, type ChatOwner } from "../chat/store.ts";
import { readBrainAccess } from "../caller-access.ts";
import { runWithIsolation } from "../member-isolation.ts";
import { runAsMember } from "../member-write-guard.ts";
import { dispatchTool } from "../../mcp/dispatch.ts";
import { digestFeatureOn, digestWanted, setDigestWanted } from "../digest/daemon.ts";
import { sendFailure, telegramCall, TelegramError, telegramErrorCode } from "./api.ts";
import { cutText, formatAnswer, replyForChatError, REPLIES } from "./reply.ts";
import type { LlmFn } from "../llm/haiku.ts";
import { classifyIntent, guessLang, itemsMeant, namesTime, withoutWhen, type IntentLang, type TelegramIntent } from "./intent.ts";
import {
  actionReply, actorFor, answerKeptText, applyLoopAction, askedAbout, asksDay, backOn, badDayText, digestItems, digestLoopIds, isPostponed, isWhichText, localDay, noDigestText, parseCallbackData, recentDigest,
  recordUndo, redrawDigest, savedText, TOASTS, undoLoops, undoMarkup, whichText, type Actor, type InlineKeyboard,
  cleanEntities, clipEntities, type MessageEntity,
} from "./actions.ts";
import { publicBase } from "../digest/destinations.ts";
import {
  botStatus,
  chatHolderLive,
  chatState,
  CHAT_ID_RE,
  claimAnswer,
  finishedState,
  holdUpdate,
  loadBotToken,
  openUpdate,
  recordBotError,
  setChatThread,
  leaseClock,
  SEND_START_MS,
  takeReplyLease,
  dropSendLease,
  extendSendLease,
  holdPendingReply,
  pendingReply,
  TELEGRAM_SEND_TIMEOUT_MS,
  setUpdateState,
  takeRedraw,
  TelegramStateError,
  UpdateLostError,
  type UpdateRun,
} from "./store.ts";

export { TELEGRAM_UPDATE_JOB_KIND };

/**
 * What the job carries: the update's id, its chat and the linking it arrived
 * on (holder and link id), the text, whether it was forwarded, and when it was
 * sent. A payload without the linking is never answered.
 */
export interface TelegramJobPayload {
  update_id: number;
  chat_id: string;
  member_id?: string | null;
  link_id?: string;
  text: string;
  forwarded?: boolean;
  at?: string;
  /** A press of one of the bot's buttons: its query id, data, and the message it sits under (id, text, its formatting). No text then. */
  callback?: { id: string; data: string; message_id: number; text?: string; entities?: MessageEntity[] };
  /** The bot message this one replies to: its id, and its text. */
  reply_to?: { message_id: number; text?: string };
}

export interface TelegramJobDeps {
  env?: NodeJS.ProcessEnv;
  fetch?: FetchFn;
  /** Base for the conversation link in a reply; defaults to MEMRAIN_PUBLIC_URL. */
  publicUrl?: string;
  /** Test seams forwarded to the chat engine. */
  chat?: Pick<ChatCtx, "sonnetFn" | "pagesFn" | "embedFn" | "embedQuery">;
  /** Waits between send attempts (default 1 s, then 3 s). */
  sendRetryDelaysMs?: readonly number[];
  /** Test seam: the utility model that reads what a plain message means (intent.ts). */
  intentLlm?: LlmFn;
  /** Test seam: the clock "in two weeks" counts from. */
  now?: () => Date;
}

const DEFAULT_SEND_DELAYS_MS = [1_000, 3_000];
/** The longest wait a job sleeps through in its worker slot; a longer 429 goes back to the queue. */
const MAX_SLEEP_MS = 30_000;
/** Telegram's retry_after is honoured up to this. */
const MAX_RATE_LIMIT_WAIT_MS = 10 * 60_000;
/** How long a run waits in the queue while another one holds its update. */
const HELD_WAIT_MS = 10_000;
/** How often a run tries to save a paid answer, or that a reply was sent; a few minutes at the default delays. */
const SAVE_TRIES = 60;
/** A redraw waits this often, this long, for its turn before the job goes back to the queue. */
const REDRAW_TRIES = 20;
const REDRAW_WAIT_MS = 150;

function parsePayload(raw: Record<string, unknown>, env: NodeJS.ProcessEnv): TelegramJobPayload {
  const p = raw as Partial<TelegramJobPayload>;
  if (typeof p.update_id !== "number" || !Number.isSafeInteger(p.update_id) || p.update_id < 0) {
    throw new UnrecoverableJobError("refused: telegram_update: update_id is required");
  }
  if (typeof p.chat_id !== "string" || !CHAT_ID_RE.test(p.chat_id)) throw new UnrecoverableJobError("refused: telegram_update: chat_id is required");
  if (p.callback !== undefined) {
    const c = p.callback as Partial<NonNullable<TelegramJobPayload["callback"]>>;
    if (typeof c !== "object" || c === null || typeof c.id !== "string" || c.id.length > 64 || typeof c.data !== "string" || c.data.length > 64
      || typeof c.message_id !== "number" || !Number.isSafeInteger(c.message_id) || (c.text !== undefined && typeof c.text !== "string")) {
      throw new UnrecoverableJobError("refused: telegram_update: callback is malformed");
    }
    // Checked again here (the webhook checked them first): a malformed entity is dropped, not acted on.
    if (c.entities !== undefined) c.entities = cleanEntities(c.entities, c.text ?? "", publicBase(env));
  } else if (typeof p.text !== "string" || p.text.trim() === "") throw new UnrecoverableJobError("refused: telegram_update: text is required");
  if (p.reply_to !== undefined) {
    const r = p.reply_to as Partial<NonNullable<TelegramJobPayload["reply_to"]>>;
    if (typeof r !== "object" || r === null || typeof r.message_id !== "number" || !Number.isSafeInteger(r.message_id) || (r.text !== undefined && typeof r.text !== "string")) {
      throw new UnrecoverableJobError("refused: telegram_update: reply_to is malformed");
    }
  }
  if (p.member_id !== undefined && p.member_id !== null && typeof p.member_id !== "string") throw new UnrecoverableJobError("refused: telegram_update: member_id must be a string");
  if (p.link_id !== undefined && typeof p.link_id !== "string") throw new UnrecoverableJobError("refused: telegram_update: link_id must be a string");
  if (p.forwarded !== undefined && typeof p.forwarded !== "boolean") throw new UnrecoverableJobError("refused: telegram_update: forwarded must be a boolean");
  if (p.at !== undefined && (typeof p.at !== "string" || Number.isNaN(Date.parse(p.at)))) throw new UnrecoverableJobError("refused: telegram_update: at is not a timestamp");
  return p as TelegramJobPayload;
}

export type TelegramMessageKind = "start" | "help" | "note" | "question" | "digest";

/**
 * What a message is. `/ask <text>`, or plain text ending in a question mark,
 * is a question; `/note <text>`, a forwarded message, and any other plain text
 * is a note. A command with nothing after it gets the help line. `/digest`
 * switches the sender's morning digest (`on`, `off`) or, alone, says whether
 * it is on; anything else after it gets the help line.
 */
export function classifyTelegramMessage(text: string, forwarded: boolean): { kind: TelegramMessageKind; body: string } {
  const t = text.trim();
  const command = /^\/(\w+)(?:@\w+)?(?:\s(.*))?$/s.exec(t);
  const name = command?.[1]?.toLowerCase();
  const rest = (command?.[2] ?? "").trim();
  if (name === "start") return { kind: "start", body: "" };
  if (name === "help") return { kind: "help", body: "" };
  if (name === "digest") {
    const arg = rest.toLowerCase();
    return arg === "" || arg === "on" || arg === "off" ? { kind: "digest", body: arg } : { kind: "help", body: "" };
  }
  if (name === "note" || name === "ask") return rest === "" ? { kind: "help", body: "" } : { kind: name === "ask" ? "question" : "note", body: rest };
  if (forwarded) return { kind: "note", body: t };
  return { kind: t.endsWith("?") || t.endsWith("？") ? "question" : "note", body: t };
}

/** The chat owner a question is answered for, or null when that member may no longer read. */
async function questionOwner(storage: Storage, memberId: string | null): Promise<{ owner: ChatOwner; access: ChatOwnerAccess } | null> {
  const engine = storage.engine();
  if (memberId !== null) return memberChatOwnerFor(engine, memberId);
  // The admin's own chat owner, narrowed on a team brain like the admin's Ask.
  const access = await chatOwnerAccess(engine, OPERATOR_CHAT_OWNER);
  return { owner: isolatedChatOwner(operatorOwner(), access), access };
}

async function answerText(
  storage: Storage, p: TelegramJobPayload, question: string, holder: { memberId: string | null; threadId: string | null },
  deps: TelegramJobDeps, signal: AbortSignal, context?: string,
): Promise<{ text: string; threadId: string | null } | null> {
  const engine = storage.engine();
  const env = deps.env ?? process.env;
  const asker = await questionOwner(storage, holder.memberId);
  if (asker === null) return null;
  const { owner, access } = asker;
  const thread = holder.threadId !== null && (await getChatThread(engine, owner, holder.threadId)) ? holder.threadId : undefined;
  try {
    // A member's turn writes as the member, so a disable mid-turn stops its writes too.
    const answer = await runAsMember(holder.memberId, () => runWithIsolation(access.isolation, access.folder, () => runChatTurn(
      { storage, owner, env, signal, ...(deps.chat ?? {}) },
      { message: question, ...(thread !== undefined ? { threadId: thread } : {}), ...(context !== undefined ? { context } : {}) },
      () => {},
    )));
    return { text: formatAnswer(answer, deps.publicUrl ?? env.MEMRAIN_PUBLIC_URL, holder.memberId !== null), threadId: answer.thread_id };
  } catch (e) {
    // Stopped mid-turn (shutdown): the queue runs the job again, which sends "try again".
    signal.throwIfAborted();
    if (e instanceof ChatError) return { text: replyForChatError(e.code), threadId: null };
    console.error(`[telegram] answer failed: ${e instanceof Error ? e.name : "error"}`);
    return { text: REPLIES.error, threadId: null };
  }
}

/**
 * Send the reply. Each attempt takes a send lease first (store.ts
 * takeReplyLease), whose check `allowed` is: a chat revoked or relinked
 * meanwhile gets nothing, and a run that no longer holds the update (`run`)
 * sends nothing. A run that died in its send leaves open whether the reply
 * arrived: the next one sends it again, so it arrives twice at worst. No
 * transaction is held while Telegram answers. A lease that took too long to
 * get is given back and the job waits in the queue: no attempt was made. What
 * happens after a failure depends on what it says about delivery
 * (api.ts sendFailure):
 *   - never reached Telegram: retried after each of `sendRetryDelaysMs`;
 *   - refused with a 4xx: not retried;
 *   - rate limited (429): retried after Telegram's retry_after, up to
 *     MAX_RATE_LIMIT_WAIT_MS; a wait longer than MAX_SLEEP_MS keeps the reply
 *     and its lease (holdPendingReply) and puts the job back in the queue
 *     (DeferJobError) instead of sleeping in a worker slot;
 *   - unknown outcome (timeout, 5xx, a broken answer): retried once at most,
 *     so a reply arrives twice at worst; its lease stays for UNCERTAIN_SEND_MS.
 * `held` is the lease a reply that waited in the queue kept; it ends once
 * the next attempt holds the chat (or finds it gone). The caller ends the
 * update, then drops the lease it gets back.
 */
async function sendReply(
  engine: Engine, run: UpdateRun, token: string, chatId: string, text: string, deps: TelegramJobDeps,
  allowed: (tx: Engine) => Promise<boolean>, held: string | null, markup: InlineKeyboard | null = null,
): Promise<{ lease: string } | { stop: "finished" | "revoked" }> {
  const delays = deps.sendRetryDelaysMs ?? DEFAULT_SEND_DELAYS_MS;
  let uncertainRetried = false;
  for (let attempt = 0; ; attempt++) {
    run.signal.throwIfAborted();
    const asked = leaseClock.now();
    const taken = await takeReplyLease(engine, run.id, chatId, run.own, allowed);
    if (held !== null) {
      await dropSendLease(engine, held);
      held = null;
    }
    if ("stop" in taken) return taken;
    const { lease } = taken;
    // Later attempts find this run's own lease, whose outcome is known here.
    if (attempt === 0) uncertainRetried = taken.uncertain;
    const late = leaseClock.now() - asked > SEND_START_MS;
    if (late || run.signal.aborted) {
      // Not sent. While an earlier send is uncertain the lease stays, so the next run knows of it.
      if (!uncertainRetried) await dropSendLease(engine, lease);
      run.signal.throwIfAborted();
      throw new DeferJobError(new Date(Date.now() + HELD_WAIT_MS), "telegram_reply_late");
    }
    let failure: unknown = null;
    try {
      await telegramCall(token, "sendMessage", {
        chat_id: chatId, text, link_preview_options: { is_disabled: true }, ...(markup !== null ? { reply_markup: markup } : {}),
      }, {
        timeoutMs: TELEGRAM_SEND_TIMEOUT_MS,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      });
    } catch (e) {
      failure = e;
    }
    if (failure === null) return { lease };
    const kind = sendFailure(failure);
    if (kind === "uncertain") {
      // The lease stays: Telegram may still deliver this attempt.
      if (uncertainRetried) throw failure;
      uncertainRetried = true;
      await sleep(delays[0] ?? 0);
      continue;
    }
    if (kind === "not_sent") {
      await dropSendLease(engine, lease);
      if (!(failure instanceof TelegramError) || failure.code !== "telegram_unreachable" || attempt >= delays.length) throw failure;
      await sleep(delays[attempt]!);
      continue;
    }
    const retryAfter = failure instanceof TelegramError ? failure.retryAfterSeconds : null;
    const wait = Math.min(retryAfter !== null ? retryAfter * 1000 : delays[attempt] ?? delays.at(-1) ?? 1000, MAX_RATE_LIMIT_WAIT_MS);
    if (wait > MAX_SLEEP_MS) {
      const until = Date.now() + wait;
      await run.write(async (tx) => {
        await extendSendLease(tx, lease, until + TELEGRAM_SEND_TIMEOUT_MS + 60_000);
        await holdPendingReply(tx, run.id, { text, markup }, lease);
      });
      throw new DeferJobError(new Date(until), "telegram_rate_limited");
    }
    if (attempt >= delays.length) {
      await dropSendLease(engine, lease);
      throw failure;
    }
    // Not sent: the lease holds the chat through the wait, and ends once the next attempt takes its own.
    held = lease;
    await sleep(wait);
  }
}

function sleep(ms: number): Promise<unknown> {
  return new Promise((r) => setTimeout(r, ms));
}

export interface TelegramNoteInput {
  /** The member holding the chat; null for the owner. */
  memberId: string | null;
  updateId: number;
  text: string;
  /** When the message was sent; names the page's day. */
  at: string;
}

export type TelegramNoteOutcome =
  | { outcome: "saved" | "held"; slug: string }
  | { outcome: "refused"; code: string }
  | { outcome: "not_ready" };

const NOTE_PREFIX = "telegram/";
const NOTE_TITLE_MAX = 80;
/** page_put refusals no retry changes. */
const NOTE_TERMINAL: ReadonlySet<string> = new Set([
  "permission_denied", "insufficient_scope", "invalid_params", "secret_detected", "secret_rejected",
  "quarantined", "page_quarantined", "page_too_large", "tenant_limit_reached",
]);

/** Where a person's notes go: a member's personal source; the owner's own personal source, else `default`. */
async function noteTarget(storage: Storage, memberId: string | null): Promise<{ sourceId: string; ownerMember: string | null } | null> {
  const engine = storage.engine();
  if (memberId !== null) {
    const r = await engine.query<{ personal_source_id: string | null }>(`SELECT personal_source_id FROM members WHERE id = $1`, [memberId]);
    const personal = r.rows[0]?.personal_source_id ?? null;
    return personal === null ? null : { sourceId: personal, ownerMember: null };
  }
  const owner = (await readBrainAccess(engine)).ownerMember;
  if (owner === null) return { sourceId: "default", ownerMember: null };
  const r = await engine.query<{ personal_source_id: string | null }>(`SELECT personal_source_id FROM members WHERE id = $1`, [owner]);
  const personal = r.rows[0]?.personal_source_id ?? null;
  return personal === null ? { sourceId: "default", ownerMember: null } : { sourceId: personal, ownerMember: owner };
}

/** The principal, writer and spend client of a person's Telegram notes. */
export function telegramNoteClientId(memberId: string | null): string {
  return memberId !== null ? `telegram:member:${memberId}` : "telegram:operator";
}

/**
 * Save a Telegram note as `telegram/<date>-<update id>` in the person's own
 * space, through the page_put dispatch under a principal that writes only
 * there and only under telegram/. A member's write runs as that member, so the
 * write guard refuses it once she is disabled. The page is only ever created:
 * one already there, also one deleted since, stays as it is. `within` runs in
 * the transaction that writes it.
 */
export async function writeTelegramNote(
  storage: Storage, input: TelegramNoteInput, within?: (tx: Engine, outcome: "saved" | "held") => Promise<void>,
): Promise<TelegramNoteOutcome> {
  const target = await noteTarget(storage, input.memberId);
  if (target === null) return { outcome: "not_ready" };
  // The owner's own personal source is a member's source on a team brain: the write names the owner member.
  const writer = input.memberId ?? target.ownerMember;
  const clientId = telegramNoteClientId(input.memberId);
  const auth: AuthInfo = {
    token: "",
    clientId,
    scopes: ["write"],
    sourceId: target.sourceId,
    allowedSources: [target.sourceId],
    boundSlugPrefixes: [NOTE_PREFIX],
    budgetUsdPerDay: null,
    isPublic: false,
    ...(writer !== null ? { memberId: writer } : {}),
  };
  const body = input.text.trim();
  const slug = `${NOTE_PREFIX}${new Date(input.at).toISOString().slice(0, 10)}-${input.updateId}`;
  const title = cutText(body.replace(/\s+/g, " "), NOTE_TITLE_MAX);
  const result = await runAsMember(writer, () => dispatchTool(storage, {
    name: "page_put",
    arguments: { slug, type: "note", title, markdown_body: body, compiled_truth: { telegram_update_id: input.updateId }, written_by: clientId, expected_version: 0 },
  }, {
    isPublic: false,
    authInfo: auth,
    ...(input.memberId !== null ? { memberPrincipal: `member:${input.memberId}` as const, trustCeiling: "member" as const } : {}),
    ...(within !== undefined ? { withinWrite: (tx: Engine, written: { held?: unknown }) => within(tx, written.held !== undefined ? "held" : "saved") } : {}),
  }));
  const text = result.content?.[0]?.text ?? "{}";
  let parsed: { error?: unknown; held?: unknown } = {};
  try { parsed = JSON.parse(text) as typeof parsed; } catch { /* the outcome below still stands */ }
  if (result.isError) {
    const code = typeof parsed.error === "string" && /^[a-z_]{1,64}$/.test(parsed.error) ? parsed.error : "unknown";
    if (NOTE_TERMINAL.has(code)) return { outcome: "refused", code };
    if (code === "version_conflict") {
      // scope: upstream the writer's own space; asks only whether this update's note is there, also when deleted since
      const there = await storage.engine().query(
        `SELECT 1 FROM pages WHERE slug = $1 AND source_id = $2 AND compiled_truth->>'telegram_update_id' = $3`, [slug, target.sourceId, String(input.updateId)]);
      // Something else at this address: the note is not saved, and says so.
      return there.rows.length > 0 ? { outcome: "saved", slug } : { outcome: "refused", code };
    }
    throw new Error(`telegram_update: page_put failed (${code})`);
  }
  if (parsed.held === "source_busy") throw new Error("telegram_update: page_put failed (source_busy)");
  return { outcome: parsed.held !== undefined ? "held" : "saved", slug };
}

/** The chat is still approved on the same linking, its holder may still use it, and the same bot is still connected and answering. */
async function stillAllowed(
  engine: Engine, chatId: string, linking: { memberId: string | null; linkId: string }, token: string, env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const memberId = linking.memberId;
  const chat = await chatState(engine, chatId);
  const bot = await botStatus(engine);
  if (chat.state !== "approved" || chat.memberId !== memberId || chat.linkId !== linking.linkId || !bot.enabled || !bot.connected) return false;
  if (!(await chatHolderLive(engine, memberId))) return false;
  try {
    return (await loadBotToken(engine, env)) === token;
  } catch (e) {
    if (e instanceof TelegramStateError) return false;
    throw e;
  }
}

export async function runTelegramUpdateJob(
  storage: Storage,
  raw: Record<string, unknown>,
  deps: TelegramJobDeps = {},
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const env = deps.env ?? process.env;
  const p = parsePayload(raw, env);
  const engine = storage.engine();
  signal?.throwIfAborted();
  const run = await holdUpdate(engine, p.update_id, signal);
  const held = () => new DeferJobError(new Date(Date.now() + HELD_WAIT_MS), "telegram_update_in_flight");
  if (run === null) throw held();
  try {
    return await handleUpdate(storage, p, run, deps, env);
  } catch (e) {
    if (!run.lost()) throw e;
    const state = await finishedState(engine, p.update_id);
    if (state === null) throw held();
    return { update_id: p.update_id, skipped: state };
  } finally {
    await run.release();
  }
}

/** The whole of one run, by the run that holds the update. */
async function handleUpdate(
  storage: Storage, p: TelegramJobPayload, run: UpdateRun, deps: TelegramJobDeps, env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  const engine = storage.engine();
  const { signal } = run;
  const end = (state: "answered" | "failed" | "dropped") => run.write((tx) => setUpdateState(tx, p.update_id, state));
  await run.write((tx) => openUpdate(tx, p.update_id));
  const state = await finishedState(engine, p.update_id);
  if (state !== null) return { update_id: p.update_id, skipped: state };

  const chat = await chatState(engine, p.chat_id);
  const bot = await botStatus(engine);
  if (chat.state !== "approved" || !bot.enabled || !bot.connected) {
    await end("dropped");
    return { update_id: p.update_id, skipped: chat.state !== "approved" ? "chat_not_approved" : "bot_off" };
  }
  if (p.link_id === undefined || p.member_id === undefined || p.link_id !== chat.linkId || p.member_id !== chat.memberId) {
    await end("dropped");
    return { update_id: p.update_id, skipped: "chat_relinked" };
  }
  const holder = { memberId: chat.memberId, threadId: chat.threadId, linkId: chat.linkId };
  const dropped = async () => {
    await end("dropped");
    return { update_id: p.update_id, skipped: "person_not_live" };
  };
  if (!(await chatHolderLive(engine, holder.memberId))) return dropped();
  let token: string;
  try {
    token = await loadBotToken(engine, env);
  } catch (e) {
    if (!(e instanceof TelegramStateError)) throw e;
    await end("failed");
    await recordBotError(engine, e.code);
    throw new UnrecoverableJobError(`refused: telegram_update: ${e.code}`);
  }

  if (p.callback !== undefined) return runButton(engine, run, p, holder, token, env, deps);
  const said = p.text!;
  let message = classifyTelegramMessage(said, p.forwarded === true);
  // A reply that waited out a long 429 in the queue, or was saved with the change it tells of, goes out as it was written.
  const pending = await pendingReply(engine, p.update_id);
  let lang: IntentLang = guessLang(said);
  let feedback: Reply | null = null;
  // Only the owner's chats are read by the model; a chat kept from a database with members keeps the old rule.
  const plain = pending === null && holder.memberId === null && isPlain(p);
  if (plain && (await undoLoops(engine, p.update_id, p.chat_id)) !== null) {
    // Changed by an earlier run that kept no reply (a release before this one): what it said and when is not known, so no Undo.
    feedback = { text: answerKeptText(lang), markup: null };
  } else if (plain) {
    // The model is paid: only for a chat still allowed.
    if (!(await stillAllowed(engine, p.chat_id, holder, token, env))) return dropped();
    const read = await readIntent(engine, p, holder.memberId, deps);
    // The model took a moment: the job may have been stopped, or the chat moved, meanwhile.
    signal.throwIfAborted();
    if (!(await stillAllowed(engine, p.chat_id, holder, token, env))) return dropped();
    if (read.intent !== null) {
      if (read.intent.lang !== "other") lang = read.intent.lang;
      if (read.intent.kind === "digest_feedback") {
        feedback = read.actor === null || read.items.length === 0
          ? { text: noDigestText(lang), markup: null }
          : await applyFeedback(engine, run, p.chat_id, read.actor, read.intent, read.items, lang, said, p.reply_to?.text !== undefined && isWhichText(p.reply_to.text) ? p.reply_to.text : null, deps.now?.() ?? new Date());
      } else {
        message = { kind: read.intent.kind, body: said.trim() };
      }
    }
  }
  let text: string;
  let markup: InlineKeyboard | null = null;
  let outcome = "answered";
  if (pending !== null) {
    text = pending.text;
    markup = pending.markup;
  } else if (feedback !== null) {
    text = feedback.text;
    markup = feedback.markup;
    outcome = "digest_feedback";
  } else if (message.kind === "start" || message.kind === "help") {
    text = message.kind === "start" ? REPLIES.start : REPLIES.help;
  } else if (message.kind === "digest") {
    // The choice is the person's, whichever of their chats it comes from (core/digest/daemon.ts).
    if (!(await stillAllowed(engine, p.chat_id, holder, token, env))) return dropped();
    text = await digestCommand(run, holder.memberId, message.body, env);
  } else if (message.kind === "note") {
    if (!(await stillAllowed(engine, p.chat_id, holder, token, env))) return dropped();
    const note = await writeTelegramNote(storage, { memberId: holder.memberId, updateId: p.update_id, text: message.body, at: p.at ?? new Date().toISOString() }, async (tx, saved) => {
      await run.own(tx);
      await holdPendingReply(tx, p.update_id, { text: saved === "held" ? REPLIES.held : savedText(lang), markup: null }, null);
    });
    outcome = note.outcome;
    text = note.outcome === "saved" ? savedText(lang) : note.outcome === "held" ? REPLIES.held : note.outcome === "not_ready" ? REPLIES.notReady : REPLIES.notSaved;
  } else {
    if (!(await stillAllowed(engine, p.chat_id, holder, token, env))) return dropped();
    const mine = await run.write(async (tx) => {
      const claimed = await claimAnswer(tx, p.update_id);
      // A job stopped by now has not begun the turn: nothing is saved and the next run does.
      signal.throwIfAborted();
      return claimed;
    });
    if (!mine) {
      // An earlier run started the turn and did not finish: no second paid answer.
      text = REPLIES.error;
    } else {
      void telegramCall(token, "sendChatAction", { chat_id: p.chat_id, action: "typing" }, deps.fetch ? { fetch: deps.fetch } : {}).catch(() => {});
      const answer = await answerText(storage, p, message.body, holder, deps, signal, p.reply_to?.text);
      if (answer === null) return dropped();
      text = answer.text;
      // Paid for: a run after this one sends it as it is.
      await keepSaving(() => run.write(async (tx) => {
        if (answer.threadId !== null) await setChatThread(tx, p.chat_id, answer.threadId);
        await holdPendingReply(tx, p.update_id, { text: answer.text, markup: null }, null);
      }), deps);
    }
  }
  // An answer can take minutes, and a retry waits: the chat may have been
  // revoked or moved, its member disabled, or the bot disconnected or swapped,
  // meanwhile. Nothing is sent then.
  let sent: Awaited<ReturnType<typeof sendReply>>;
  try {
    sent = await sendReply(engine, run, token, p.chat_id, text, deps, (tx) => stillAllowed(tx, p.chat_id, holder, token, env), pending?.lease ?? null, markup);
  } catch (e) {
    // Only Telegram's refusal ends the message. After a database error, or in a run that waits or was stopped, the queue sends the kept text.
    if (!(e instanceof TelegramError)) throw e;
    const code = telegramErrorCode(e);
    await end("failed");
    await recordBotError(engine, code);
    console.error(`[telegram] reply failed: ${code}`);
    throw new UnrecoverableJobError(`refused: telegram_update: ${code}`);
  }
  if ("stop" in sent) {
    if (sent.stop === "finished") return { update_id: p.update_id, skipped: await finishedState(engine, p.update_id) };
    await end("dropped");
    return { update_id: p.update_id, skipped: "revoked_before_reply" };
  }
  // Telegram has the reply: true whoever holds the update by now, so saved without asking.
  await keepSaving(() => setUpdateState(engine, p.update_id, "answered"), deps);
  // After it: the lease is what tells the next run of this send.
  await dropSendLease(engine, sent.lease);
  return { update_id: p.update_id, outcome, chars: text.length };
}

/**
 * Save what cannot be done again: a paid answer, or that Telegram took the
 * reply. Tried again while the database is away, or the next run would lose
 * the answer or send the reply twice.
 */
async function keepSaving(save: () => Promise<void>, deps: TelegramJobDeps): Promise<void> {
  for (let tried = 1; ; tried++) {
    try {
      return await save();
    } catch (e) {
      if (e instanceof UpdateLostError || tried >= SAVE_TRIES) throw e;
      await sleep((deps.sendRetryDelaysMs ?? DEFAULT_SEND_DELAYS_MS).at(-1) ?? 1000);
    }
  }
}

/** Typed text the rule would call a note or a question: no command, not forwarded. The model reads only these. */
function isPlain(p: TelegramJobPayload): boolean {
  return p.forwarded !== true && !(p.text ?? "").trim().startsWith("/");
}

/**
 * `/digest`, `/digest on` and `/digest off`. A change is saved with its reply:
 * run again, the command says the same and does not change a later choice.
 */
async function digestCommand(run: UpdateRun, memberId: string | null, body: string, env: NodeJS.ProcessEnv): Promise<string> {
  return run.write(async (tx) => {
    if (body !== "") await setDigestWanted(tx, memberId, body === "on");
    const on = await digestWanted(tx, memberId);
    let text = body === "on" ? REPLIES.digestOn : body === "off" ? REPLIES.digestOff : REPLIES.digestStatus(on);
    if (on && !digestFeatureOn(env)) text += REPLIES.digestNotYet;
    if (body !== "") await holdPendingReply(tx, run.id, { text, markup: null }, null);
    return text;
  });
}

/** A reply to send, with its button. */
interface Reply { text: string; markup: InlineKeyboard | null }

type DigestItem = { n: number; loop: { id: number; summary: string; loop_type: string } };

/**
 * What a plain message means, with the digest it may be about: the one it
 * replies to, or (not a reply at all) the chat's latest digest from the last
 * day. Only items still open are offered to the model, by their digest number.
 */
async function readIntent(
  engine: Engine, p: TelegramJobPayload, memberId: string | null, deps: TelegramJobDeps,
): Promise<{ intent: TelegramIntent | null; actor: Actor | null; items: DigestItem[] }> {
  const actor = await actorFor(engine, memberId);
  let items: DigestItem[] = [];
  if (actor !== null) {
    // Answering the bot's own "which ones?": the latest digest, as far as the question listed the same items.
    const question = p.reply_to !== undefined && isWhichText(p.reply_to.text ?? "") ? p.reply_to.text! : null;
    const ids = p.reply_to !== undefined && question === null
      ? await digestLoopIds(engine, p.chat_id, p.reply_to.message_id, actor.recipient)
      : (await recentDigest(engine, p.chat_id, actor.recipient))?.loopIds ?? null;
    if (ids !== null) items = (await digestItems(engine, actor, ids)).filter((i) => i.loop.status === "open" && (question === null || askedAbout(question, { n: i.n, summary: i.loop.summary })));
  }
  const intent = await classifyIntent(
    { text: p.text ?? "", items: items.map((i) => ({ n: i.n, summary: i.loop.summary, type: i.loop.loop_type })), replyTo: p.reply_to?.text ?? null, ...(actor !== null ? { today: localDay(deps.now?.() ?? new Date()) } : {}) },
    deps.intentLlm,
  );
  return { intent, actor, items };
}

/**
 * Apply a reply about digest items: close, keep or postpone the ones it names (or all, when it
 * says so), and answer with what changed and an Undo. A reply that does not
 * say which of several changes nothing and is asked.
 */
async function applyFeedback(
  engine: Engine, run: UpdateRun, chatId: string, actor: Actor, intent: Extract<TelegramIntent, { kind: "digest_feedback" }>, items: DigestItem[],
  lang: IntentLang, said: string, question: string | null, now: Date,
): Promise<Reply> {
  // The day is the model's reading: it counts when the person named a time, or the bot's own question had it.
  const until = intent.until !== undefined && (namesTime(said, intent.when) || (question !== null && asksDay(question, intent.until))) ? intent.until : undefined;
  const back = intent.action === "later" ? backOn(until, now) : null;
  if (intent.action === "later" && back === null) return { text: badDayText(lang), markup: null };
  const chosen = itemsMeant(intent.items, items, withoutWhen(said, intent.when));
  if (chosen === null) return { text: whichText(lang, intent.action, items.map((i) => ({ n: i.n, summary: i.loop.summary })), back?.day), markup: null };
  const number = new Map(chosen.map((i) => [i.loop.id, i.n]));
  // The change, its Undo and the reply are saved together: a run after a crash says what this one did. One transaction
  // also gives every item the same answer time, the one its Undo carries.
  return run.write(async (tx) => {
    const r = await applyLoopAction(tx, actor, intent.action, chosen.map((i) => i.loop.id), back?.at ?? null, { anew: true });
    // "Still open" changes nothing an Undo would put back.
    const undo = r.changed.length > 0 && intent.action !== "keep";
    const reply = {
      text: actionReply(lang, intent.action, r.changed.map((l) => ({ n: number.get(l.id) ?? 0, summary: l.summary })), r.refused.length, back?.day),
      markup: undo ? undoMarkup(run.id, lang, r.changed) : null,
    };
    if (undo) await recordUndo(tx, run.id, chatId, r.changed.map((l) => l.id));
    if (r.changed.length > 0) await holdPendingReply(tx, run.id, reply, null);
    return reply;
  });
}

/**
 * A press of one of the bot's buttons. The chat is checked as for a message;
 * the data names one action and one id (actions.ts parseCallbackData), and
 * the loop is acted on only when the digest under which the button sits, in
 * this chat and for its holder, listed it (an Undo: only loops its reply
 * closed), within the holder's write scope. The press is always answered (a
 * short toast); the digest is redrawn with its marks and buttons, or an Undo's
 * message loses its button. Nothing here calls a model. The change is saved
 * with its toast before Telegram is told, and the update ends after the
 * redraw: a press run again changes nothing more, it only tells and redraws.
 * Redraws of one message go one after another (store.ts takeRedraw), each
 * drawn once it has its turn, so two quick presses leave the later state.
 */
async function runButton(
  engine: Engine, run: UpdateRun, p: TelegramJobPayload, holder: { memberId: string | null; linkId: string }, token: string, env: NodeJS.ProcessEnv,
  deps: TelegramJobDeps,
): Promise<Record<string, unknown>> {
  const cb = p.callback!;
  const allowed = () => stillAllowed(engine, p.chat_id, holder, token, env);
  if (!(await allowed())) {
    await run.write((tx) => setUpdateState(tx, p.update_id, "dropped"));
    return { update_id: p.update_id, skipped: "person_not_live" };
  }
  const toast = await run.write(async (tx) => {
    const kept = await pendingReply(tx, p.update_id);
    if (kept !== null) return kept.text;
    const said = await applyPress(tx, p, holder.memberId, deps.now?.() ?? new Date());
    await holdPendingReply(tx, p.update_id, { text: said, markup: null }, null);
    return said;
  });
  run.signal.throwIfAborted();
  const call = deps.fetch ? { fetch: deps.fetch } : {};
  // Best effort: a press not answered only spins a little longer in the app.
  await telegramCall(token, "answerCallbackQuery", { callback_query_id: cb.id, text: toast }, call).catch(() => {});
  const asked = leaseClock.now();
  const turn = await redrawTurn(engine, p.chat_id, cb.message_id);
  try {
    // Drawn as the items stand now: a run that comes late must not put older marks back.
    const edit = (await allowed()) ? await pressView(engine, p, holder.memberId, toast) : null;
    run.signal.throwIfAborted();
    // Too late to be over before the turn runs out.
    if (leaseClock.now() - asked > SEND_START_MS) throw new DeferJobError(new Date(Date.now() + HELD_WAIT_MS), "telegram_redraw_late");
    if (edit !== null && edit.text !== null) {
      // "message is not modified" and the like change nothing that matters.
      await telegramCall(token, "editMessageText", {
        // Entities, not parse_mode: the text is Telegram's plain copy, and its formatting goes back as it came, moved by the marks.
        chat_id: p.chat_id, message_id: cb.message_id, text: edit.text, entities: edit.entities, reply_markup: edit.markup,
        link_preview_options: { is_disabled: true },
      }, call).catch(() => {});
    }
  } finally {
    // One that cannot be deleted now runs out on its own.
    await turn.release().catch(() => {});
  }
  await run.write((tx) => setUpdateState(tx, p.update_id, "answered"));
  return { update_id: p.update_id, outcome: "button", toast };
}

/** Wait for the turn to redraw a message; after a few seconds the job waits in the queue instead. */
async function redrawTurn(engine: Engine, chatId: string, messageId: number) {
  for (let i = 0; i < REDRAW_TRIES; i++) {
    const turn = await takeRedraw(engine, chatId, messageId);
    if (turn !== null) return turn;
    await sleep(REDRAW_WAIT_MS);
  }
  throw new DeferJobError(new Date(Date.now() + 2_000), "telegram_redraw_in_flight");
}

/** What a press changes, in the transaction that keeps its toast; returns the toast. */
async function applyPress(tx: Engine, p: TelegramJobPayload, memberId: string | null, now: Date): Promise<string> {
  const cb = p.callback!;
  const action = parseCallbackData(cb.data);
  const actor = action !== null ? await actorFor(tx, memberId) : null;
  let toast: string = TOASTS.gone;
  if (action !== null && actor !== null) {
    if (action.kind === "undo" && action.answer === null) {
      toast = TOASTS.oldUndo;
    } else if (action.kind === "undo") {
      const ids = await undoLoops(tx, action.updateId, p.chat_id);
      if (ids !== null) {
        const r = await applyLoopAction(tx, actor, "reopen", ids, null, { answer: action.answer });
        toast = TOASTS.undone(r.changed.length);
      }
    } else {
      const ids = await digestLoopIds(tx, p.chat_id, cb.message_id, actor.recipient);
      if (ids !== null && ids.includes(action.loopId)) {
        const back = action.kind === "later" ? backOn(undefined, now) : null;
        const r = await applyLoopAction(tx, actor, action.kind, [action.loopId], back?.at ?? null, action.kind === "reopen" ? { answer: action.answer } : {});
        toast = r.changed.length > 0
          ? action.kind === "reopen" ? TOASTS.reopened : action.kind === "done" ? TOASTS.done
            : back !== null ? TOASTS.later(ids.indexOf(action.loopId) + 1, back.day) : TOASTS.notNeeded
          : r.already.length > 0 ? TOASTS.already : TOASTS.refused;
        if (action.kind === "later" && r.already.length > 0) {
          const [item] = await digestItems(tx, actor, [action.loopId]);
          if (item !== undefined && isPostponed(item.loop)) toast = TOASTS.postponed(localDay(new Date(item.loop.snoozed_until!)));
        }
      }
    }
  }
  return toast;
}

/** The message a press sits under as it should read now, with the marks and buttons left; null when it stays as it is. */
async function pressView(
  engine: Engine, p: TelegramJobPayload, memberId: string | null, toast: string,
): Promise<{ text: string | null; entities: MessageEntity[]; markup: InlineKeyboard } | null> {
  const cb = p.callback!;
  const action = parseCallbackData(cb.data);
  const actor = action !== null ? await actorFor(engine, memberId) : null;
  if (action === null || actor === null) return null;
  if (action.kind === "undo") {
    if (action.answer === null || (await undoLoops(engine, action.updateId, p.chat_id)) === null) return null;
    const text = cb.text !== undefined ? cutText(`${cb.text}\n\n↩ ${toast}`, 4096) : null;
    // Appended at the end, so the message's own formatting keeps its places (cut only if the text was).
    return { text, entities: text !== null ? clipEntities(cb.entities ?? [], text.length) : [], markup: { inline_keyboard: [] } };
  }
  const ids = await digestLoopIds(engine, p.chat_id, cb.message_id, actor.recipient);
  return ids !== null && ids.includes(action.loopId) ? redrawDigest(engine, actor, cb.text ?? null, cb.entities ?? [], ids) : null;
}

export function registerTelegramHandler(storage: Storage, deps: TelegramJobDeps = {}): void {
  registerHandler(TELEGRAM_UPDATE_JOB_KIND, (payload, ctx) => runTelegramUpdateJob(storage, payload, deps, ctx.signal));
}
