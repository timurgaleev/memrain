/**
 * purge phase — hard-deletes content that has aged past the soft-delete TTL,
 * and prunes telemetry tables (volunteer events, write requests, request log),
 * decided write-gate holds with old receipts,
 * Telegram's expired link rows (core/telegram/store.ts purgeTelegram) and
 * expired OAuth tokens and codes. It also closes spending holds that ran out.
 *
 * Soft-delete (documents + pages) is a reversible column flip; this phase is
 * the reaper that finally frees the row once it's older than its TTL (an
 * archived document has none and stays): `SOFT_DELETE_TTL_HOURS` for documents,
 * `PAGE_SOFT_DELETE_TTL_HOURS` for pages. Set-based, cascades to chunks/embeddings/links
 * via FK. Idempotent: a run with nothing expired is a no-op.
 */
import type { Engine } from "../engine/interface.ts";
import {
  purgeExpiredDocuments,
  SOFT_DELETE_TTL_HOURS,
} from "../destructive-guard.ts";
import { purgeStaleVolunteerEvents } from "../context/volunteer-events.ts";
import { purgeDeletedPages } from "../pages-purge.ts";
import { purgeExpiredWriteRequests } from "../write-requests.ts";
import { forgetCallers, purgeRequestLog } from "../request-log-retention.ts";
import { purgeOldChat } from "../chat/store.ts";
import { chatConfig } from "../chat/config.ts";
import { purgeTelegram } from "../telegram/store.ts";
import { purgeAdvice } from "../digest/advice-store.ts";
import { purgeLearned } from "../learning/learned.ts";
import { purgeSettingsAudit } from "../settings-write.ts";
import { purgeWriteGateRecords } from "../write-gate-row-holds.ts";
import { OAuthProvider } from "../oauth-provider.ts";
import { expireStaleReservations } from "../budget.ts";
import { phaseFenceCheck, PhaseStoppedError } from "./phase-context.ts";

export interface PurgeResult {
  purged_documents_deleted: number;
  purged_pages: number;
  /** Expired pages left in place because a non-cascading row still references them. */
  blocked_pages: number;
  purged_volunteer_events: number;
  /** request_id records past their replay window. */
  purged_write_requests: number;
  /** mcp_request_log rows past MEMRAIN_REQUEST_LOG_RETENTION_DAYS. */
  purged_request_log: number;
  /** The run hit its batch cap; the rest goes next cycle. */
  request_log_capped: boolean;
  /** chat_messages past MEMRAIN_CHAT_RETENTION_DAYS, and threads left empty. */
  purged_chat_messages: number;
  purged_chat_threads: number;
  /** Telegram: unconfirmed chats past their confirm time, link codes older than a day, run-out send leases, old update ids. */
  purged_telegram_chats: number;
  purged_telegram_codes: number;
  purged_telegram_leases: number;
  purged_telegram_updates: number;
  /** Morning advice (digest_advice) past its 60 days. */
  purged_advice: number;
  /** Entries of the learned note past their 60 days. */
  purged_learned: number;
  /** settings_audit rows older than 180 days, beyond the newest 200. */
  purged_settings_audit: number;
  /** Decided write-gate holds and receipts older than 180 days that nothing open needs. */
  purged_write_gate: number;
  /** Expired sign-in tokens, authorization codes and spent refresh tokens. */
  purged_oauth_tokens: number;
  /** Spending holds past their time that no answer settled. They no longer count, and a late charge still settles them. */
  expired_spend_holds: number;
  /** Retention failures; a non-empty list marks the phase warn. */
  errors: string[];
}

export async function purgePhase(
  engine: Engine,
  opts: { ttlHours?: number } = {},
): Promise<PurgeResult> {
  const ttlHours = opts.ttlHours ?? SOFT_DELETE_TTL_HOURS;
  await phaseFenceCheck();
  const docs = await purgeExpiredDocuments(engine, ttlHours);
  // Pages purge: a page soft-deleted past the page TTL is hard-removed. Its
  // search mirror (page://<slug> document) was already dropped on soft-delete,
  // so this only reaps the canonical row + its version chain (FK cascade).
  // `ttlHours` is the document TTL; pages keep their own longer default.
  await phaseFenceCheck();
  const p = await purgeDeletedPages(engine);
  // Telemetry GC: prune volunteer-context feedback events past their TTL.
  // Best-effort (the helper swallows its own errors), never blocks the reaper.
  await phaseFenceCheck();
  const purged_volunteer_events = await purgeStaleVolunteerEvents(engine);
  await phaseFenceCheck();
  const purged_write_requests = await purgeExpiredWriteRequests(engine);
  // Request-log retention. A fence stop must leave the phase, not become an
  // error entry that lets the loop keep deleting under a lost lock.
  const errors: string[] = [];
  let rl = { deleted: 0, capped: false };
  await phaseFenceCheck();
  try {
    rl = await purgeRequestLog(engine, { between: phaseFenceCheck });
    await forgetCallers(engine, phaseFenceCheck);
  } catch (e) {
    if (e instanceof PhaseStoppedError) throw e;
    errors.push(`request_log: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Chat history is personal data: it does not outlive its window.
  let chat = { messages: 0, threads: 0 };
  await phaseFenceCheck();
  try {
    chat = await purgeOldChat(engine, { days: chatConfig().retentionDays, between: phaseFenceCheck });
  } catch (e) {
    if (e instanceof PhaseStoppedError) throw e;
    errors.push(`chat: ${e instanceof Error ? e.message : String(e)}`);
  }
  let telegram = { chats: 0, codes: 0, leases: 0, updates: 0 };
  await phaseFenceCheck();
  try {
    telegram = await purgeTelegram(engine);
  } catch (e) {
    errors.push(`telegram: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Old morning advice is a model's words about personal mail: it goes even when nobody gets advice any more.
  let purged_advice = 0;
  await phaseFenceCheck();
  try {
    purged_advice = await purgeAdvice(engine);
  } catch (e) {
    errors.push(`digest_advice: ${e instanceof Error ? e.message : String(e)}`);
  }
  let purged_learned = 0;
  await phaseFenceCheck();
  try {
    purged_learned = await purgeLearned(engine);
  } catch (e) {
    errors.push(`learned_items: ${e instanceof Error ? e.message : String(e)}`);
  }
  let purged_settings_audit = 0;
  await phaseFenceCheck();
  try {
    purged_settings_audit = await purgeSettingsAudit(engine);
  } catch (e) {
    errors.push(`settings_audit: ${e instanceof Error ? e.message : String(e)}`);
  }
  let purged_write_gate = 0;
  await phaseFenceCheck();
  try {
    purged_write_gate = await purgeWriteGateRecords(engine);
  } catch (e) {
    errors.push(`write_gate: ${e instanceof Error ? e.message : String(e)}`);
  }
  // The start-up sweep alone would leave them growing on a server that runs for months.
  let purged_oauth_tokens = 0;
  await phaseFenceCheck();
  try {
    purged_oauth_tokens = await new OAuthProvider({ engine }).sweepExpiredTokens();
  } catch (e) {
    errors.push(`oauth_tokens: ${e instanceof Error ? e.message : String(e)}`);
  }
  let expired_spend_holds = 0;
  await phaseFenceCheck();
  try {
    expired_spend_holds = await expireStaleReservations(engine);
  } catch (e) {
    errors.push(`spend_holds: ${e instanceof Error ? e.message : String(e)}`);
  }
  return {
    purged_documents_deleted: docs.purged_deleted,
    purged_pages: p.count,
    blocked_pages: p.blocked.length,
    purged_volunteer_events,
    purged_write_requests,
    purged_request_log: rl.deleted,
    request_log_capped: rl.capped,
    purged_chat_messages: chat.messages,
    purged_chat_threads: chat.threads,
    purged_telegram_chats: telegram.chats,
    purged_telegram_codes: telegram.codes,
    purged_telegram_leases: telegram.leases,
    purged_telegram_updates: telegram.updates,
    purged_advice,
    purged_learned,
    purged_settings_audit,
    purged_write_gate,
    purged_oauth_tokens,
    expired_spend_holds,
    errors,
  };
}
