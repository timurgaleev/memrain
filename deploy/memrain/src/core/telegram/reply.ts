/**
 * What the bot sends back: plain text (no parse_mode, so nothing in an answer
 * is read as markup), the answer first, then one short "Sources:" line naming
 * the cited pages by title, all within Telegram's 4,096-character message.
 *
 * A link to the conversation is added only for the owner's chat and only when
 * the server knows its public URL: into the admin, behind its sign-in. A
 * member's chat (kept from a Pro database) gets none, since Lite serves no
 * member app to open it in. Refusals and failures
 * get a fixed, short sentence.
 */
import type { ChatAnswer } from "../chat/chat-service.ts";
import type { ChatErrorCode } from "../chat/failures.ts";
import { PARTIAL_SEARCH_NOTE } from "../gather-degraded.ts";

export const TELEGRAM_MESSAGE_MAX = 4096;
const SOURCES_MAX = 600;
const TITLE_MAX = 80;

export const REPLIES = {
  budget: "I can't answer right now: today's spending limit for answers is reached. Please try again tomorrow.",
  refused: "I couldn't find anything in your brain that answers that.",
  disabled: "Answers are turned off on this brain.",
  budgetUnset: "Answers are off until you set a daily spending limit in Memrain.",
  spendUnchecked: "I could not check spending for the next step. Try again in a minute. If it stays so, check the daily limit on the Spend page in Memrain.",
  spendStopped: "A spending rule stopped this answer. Waiting until tomorrow does not help. The Spend page in Memrain shows which rule it was.",
  busy: "An answer is still on its way. Wait for it, then ask again.",
  tooLong: "That question is too long. Please keep it under 4,000 characters.",
  timeout: "That took too long to answer. Please try again.",
  searchFailed: "The search did not finish. Try again.",
  error: "Something went wrong while answering. Please try again.",
  start: "Ready. Ask me anything in your own words, or send me a note to save.",
  help: "Ask in your own words, or start with /ask. /note text or a forwarded message is always saved as a note in your own space. Reply to the morning digest, or use its buttons, to mark items not needed or done. /digest on or /digest off switches your morning digest.",
  digestOn: "Your morning digest is on. It comes every morning. Send /digest off to stop it.",
  digestOff: "Your morning digest is off. Send /digest on to get it again.",
  digestStatus: (on: boolean) => `Your morning digest is ${on ? "on" : "off"}. Send /digest on or /digest off to change it.`,
  digestNotYet: " It is not switched on for this brain yet, so nothing is sent until you turn it on in Memrain.",
  confirm: (check: string) =>
    `Almost done. Open Memrain and confirm this chat with the number ${check}. Until then I answer nothing here. If you did not ask for this link, ignore this message.`,
  chatTaken: "This chat is already linked to someone else in Memrain. They have to unlink it first.",
  linkBusy: "I'm finishing a previous reply in this chat. Try the link again in a few seconds.",
  slowDown: "Too many messages at once. I skipped some; send them again in a few minutes.",
  saved: "Saved to your notes.",
  held: "Your note is waiting for review before it is saved.",
  notReady: "Your Memrain account has no personal space yet, so nothing can be saved. Ask the brain owner to finish setting it up.",
  notSaved: "That note could not be saved.",
  text: "I can only read text messages.",
} as const;

/** Cut to at most `max` UTF-16 units without splitting a surrogate pair. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max - 1);
  const code = text.charCodeAt(end - 1);
  if (end > 0 && code >= 0xd800 && code <= 0xdbff) end--;
  return `${text.slice(0, end).trimEnd()}…`;
}

function oneLine(s: string): string {
  return s.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").replace(/\s+/g, " ").trim();
}

function adminBase(publicUrl: string | undefined): string | null {
  let base = (publicUrl ?? "").trim();
  while (base.endsWith("/")) base = base.slice(0, -1);
  return /^https:\/\/[^/\s]+$/i.test(base) ? base : null;
}

/** The message for an error the chat engine threw before it could answer. */
export function replyForChatError(code: ChatErrorCode | null): string {
  if (code === "rate_limited") return REPLIES.busy;
  if (code === "invalid_params") return REPLIES.tooLong;
  if (code === "budget_exhausted") return REPLIES.budget;
  if (code === "budget_unset") return REPLIES.budgetUnset;
  if (code === "spend_unchecked") return REPLIES.spendUnchecked;
  if (code === "spend_stopped") return REPLIES.spendStopped;
  if (code === "chat_disabled") return REPLIES.disabled;
  if (code === "timeout") return REPLIES.timeout;
  if (code === "search_failed") return REPLIES.searchFailed;
  return REPLIES.error;
}

export function formatAnswer(a: ChatAnswer, publicUrl?: string, member = false): string {
  if (a.status === "budget") return a.code === "budget_unset" ? REPLIES.budgetUnset : REPLIES.budget;
  if (a.status === "disabled") return REPLIES.disabled;
  if (a.status === "refused") return REPLIES.refused;
  // A stored failed turn: rate_limited there is the provider throttling, not a turn in flight.
  if (a.status !== "ok") {
    return a.code === "timeout" ? REPLIES.timeout : a.code === "budget_exhausted" ? REPLIES.budget
      : a.code === "search_failed" ? REPLIES.searchFailed : a.code === "spend_unchecked" ? REPLIES.spendUnchecked
        : a.code === "spend_stopped" ? REPLIES.spendStopped : REPLIES.error;
  }
  let body = a.answer.trim();
  if (body === "") return REPLIES.refused;

  const titles = a.citations.map((c) => `[${c.n}] ${cutText(oneLine(c.title || c.slug), TITLE_MAX)}`);
  let tail = titles.length > 0 ? `\n\nSources: ${cutText(titles.join("; "), SOURCES_MAX)}` : "";
  const base = adminBase(publicUrl);
  // The cut takes the end of a long answer; the line saying it may miss something is not part of what may go.
  if (body.endsWith(PARTIAL_SEARCH_NOTE)) {
    body = body.slice(0, -PARTIAL_SEARCH_NOTE.length).trimEnd();
    tail = `\n\n${PARTIAL_SEARCH_NOTE}${tail}`;
  }
  if (base && !member) tail += `\n${base}/admin#ask/${encodeURIComponent(a.thread_id)}`;
  return `${cutText(body, TELEGRAM_MESSAGE_MAX - tail.length)}${tail}`;
}
