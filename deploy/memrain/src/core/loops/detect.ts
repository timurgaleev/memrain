/**
 * The open-loop detector: a pure, model-free verdict over one thread's reply
 * state (signals.ts). It decides whether someone is waiting:
 *
 *   unanswered_inbound     the last substantive message is theirs, to me: I owe the reply
 *   unanswered_outbound    the last substantive message is my question: I am waiting
 *   commitment_owed_by_me  my last promise ("I'll send...") has nothing of mine after it
 *   rsvp_owed              an invitation I have not answered, for a meeting still ahead
 *
 * Precision is the product; the labelled corpus in tests/loops_detect.test.ts
 * pins every rule below, and a new false-positive class gets a row there first.
 *
 *   - machine mail (no-reply senders, RFC 3834 auto-replies, calendar notices,
 *     chat bots) neither opens nor closes a loop: an out-of-office is not the
 *     answer to my question, and an invitation is not a reply
 *   - list mail (List-Unsubscribe, List-Id, Precedence: bulk|list|junk, a
 *     no-reply Reply-To) owes no reply; a bulk category owes none either unless
 *     I wrote in the thread
 *   - CC-only (or Bcc) inbound owes no reply: I must be in To
 *   - their thanks-only message owes no reply and answers nothing
 *   - their answer to my question owes no reply unless it asks something back:
 *     a question, or a request in plain words ("Attached. Please sign it.")
 *   - my thanks-only reply to their question is not an answer; it neither
 *     closes nor restarts anything ("Will do" is a promise and does count)
 *   - my message without a question mark outside a link is an FYI, not an ask;
 *     a question in the message a forward carries is someone else's, so only
 *     the note above the forward separator counts
 *   - a thread where every participant is me opens nothing
 *   - grace: inbound 24 h, outbound 72 h, promises 24 h, measured from the
 *     oldest message of the trailing run, so a nudge never restarts the clock
 *   - nothing opens from a thread whose last activity is older than 14 days
 *   - a muted sender or thread opens nothing new (the mute itself closes its
 *     open reply-owed loops: store.ts muteLoop)
 *
 * Only a turn flip closes a loop: my reply closes the inbound side, theirs the
 * outbound side, a later message of mine a promise. Grace, CC-only, list mail
 * and mutes withhold an open but never fabricate a close.
 */
import { nextCalendarStart, type CalendarLoopSignals, type MessageSignal, type ThreadLoopSignals } from "./signals.ts";

export const INBOUND_GRACE_HOURS = 12;
export const OUTBOUND_GRACE_HOURS = 72;
export const PROMISE_GRACE_HOURS = 24;
/** Loops never open from history older than this. */
export const OPEN_WINDOW_DAYS = 14;

export type LoopType =
  | "unanswered_inbound"
  | "unanswered_outbound"
  | "commitment_owed_by_me"
  | "commitment_owed_to_me"
  | "rsvp_owed"
  | "decision_pending";

export const LOOP_TYPES: readonly LoopType[] = [
  "unanswered_inbound", "unanswered_outbound", "commitment_owed_by_me", "commitment_owed_to_me", "rsvp_owed", "decision_pending",
];

export interface LoopSuppressions {
  /** counterparty keys (signals.ts counterpartyKey). */
  senders: ReadonlySet<string>;
  /** thread refs. */
  threads: ReadonlySet<string>;
}

export interface LoopSpec {
  loopType: LoopType;
  /** Shown name (outside text) and address hash of whom the loop is about. */
  counterpartyLabel: string | null;
  counterpartyKey: string | null;
  /** The plain address, for tests and summaries only; never stored. */
  counterpartyEmail?: string;
  summary: string;
  openedAt: string;
  lastActivityAt: string;
  /** When the message (or event) the loop rests on happened. */
  evidenceAt: string;
  /** A mail promise's sentence, read off the page by the sweep (store.ts); the signals carry no text. */
  quote?: string;
  dueAt?: string;
}

export interface ThreadVerdict {
  open: LoopSpec[];
  close: LoopType[];
  /** Loops nobody waits on the account for: not answered, never owed. */
  drop?: LoopType[];
}

export interface CalendarVerdict extends ThreadVerdict {
  closedBy?: "reply" | "expired" | "cancelled";
}

const HOUR = 3_600_000;
const URL_RE = /\b(?:https?:\/\/|www\.)\S+/gi;

/** The separator line a mail client writes above a forwarded message. */
export const FORWARD_MARKER = /^(?:-{2,}\s*(?:Forwarded message|Weitergeleitete Nachricht|Пересылаемое сообщение|Пересланное сообщение|Перенаправленное сообщение)\s*-{2,}|Begin forwarded message:|Anfang der weitergeleiteten Nachricht:|Начало переадресованного сообщения:)$/i;

/**
 * The sender's own words in a stored message body: the text above the first
 * forward separator. The mail renderer keeps a forward whole, and what follows
 * the separator was written by someone else.
 */
export function textAboveForward(text: string): string {
  const lines = text.split("\n");
  const at = lines.findIndex(l => FORWARD_MARKER.test(l.trim()));
  return at < 0 ? text : lines.slice(0, at).join("\n");
}

/** A question mark outside any link, in the sender's own words (above a forward). */
export function asksQuestion(text: string): boolean {
  return textAboveForward(text).replace(URL_RE, "").includes("?");
}

const ACK_WORDS = String.raw`thanks|thank you|thx|ty|many thanks|thanks so much|thank you so much|got it|noted|received|ack|ok|okay|sounds good|cheers|great|perfect|спасибо|благодарю|спс|ок|окей|понял|поняла|принято|отлично`;
const ACK_ONLY_RE = new RegExp(String.raw`^(?:(?:${ACK_WORDS})[\s!.,)]*)+$`, "iu");
const SIGN_OFF_NAME_RE = /^\p{Lu}[\p{Ll}.]{0,19}$/u;

function trimEnd(text: string, chars: string): string {
  let end = text.length;
  while (end > 0 && chars.includes(text[end - 1]!)) end--;
  return text.slice(0, end);
}

/** "Thanks, Bob!" without its ", Bob!" (or " - Bob"). */
function dropSignOffName(t: string): string {
  const at = Math.max(t.lastIndexOf(","), t.lastIndexOf(" -"), t.lastIndexOf(" –"), t.lastIndexOf(" —"));
  if (at <= 0) return t;
  let tail = t.slice(at + 1).trim();
  if ("-–—".includes(tail[0] ?? "x")) tail = tail.slice(1).trim();
  return SIGN_OFF_NAME_RE.test(trimEnd(tail, "!. ")) ? t.slice(0, at) : t;
}

/** A short message that only acknowledges ("Thanks!", "Got it, thanks.", "Thanks, Bob!"). */
export function isAcknowledgementOnly(text: string): boolean {
  const t = text.split(/\s/).filter(Boolean).join(" ");
  if (t.length === 0 || t.length > 60) return false;
  return ACK_ONLY_RE.test(t) || ACK_ONLY_RE.test(dropSignOffName(t));
}

const PROMISE_VERBS = String.raw`send|share|get back|follow up|check|look into|take a look|review|circle back|confirm|update you|forward|prepare|draft|ping|call|book|schedule|fix|sort (?:it|this|that) out`;
const PROMISE_RES = [
  new RegExp(String.raw`\b(?:i['’]ll|i will|i['’]m going to|let me)\s+(?:(?:also|then|quickly|definitely|probably)\s+)?(?:${PROMISE_VERBS})\b`, "i"),
  /(?:^|[\s.!,])will do\b(?![^.!?\n]*\?)/i,
  /(?:^|[^\p{L}])(?:пришлю|отправлю|вышлю|перешлю|посмотрю|проверю|уточню|вернусь|отпишусь|напишу|подготовлю|сделаю)(?:$|[^\p{L}])/iu,
];

/** A promise that names what will be done, not a bare "will do". */
export function namesPromisedAct(text: string): boolean {
  return PROMISE_RES[0]!.test(text) || PROMISE_RES[2]!.test(text);
}

/** A first-person promise to do something ("I'll send it tomorrow", "Let me check", "Will do"). */
export function makesPromise(text: string): boolean {
  return PROMISE_RES.some(re => re.test(text));
}

/** Phrases that only look like a request; cut before the request rules read the text. */
const POLITE_RES = [
  /\b(?:please|kindly)\s+(?:also\s+)?(?:find|see|note|accept|excuse|ignore|disregard|be (?:advised|aware)|feel free|do(?:n['’]t| not) hesitate)\b/giu,
  /\b(?:let (?:me|us) know|contact (?:me|us)|call (?:me|us)|reach out)\s+(?:if|should)\s+(?:you\s+(?:have|need|require|run into)|there|any|something|that|this)[^.!?\n]*/giu,
  // Tried only where a sentence starts: from every letter of it a long mail took seconds.
  /(?<![^.!?\n])[^.!?\n]*(?<!\p{L})bei\s+(?:\p{L}+\s+)?(?:rück)?fragen(?!\p{L})[^.!?\n]*/giu,
  /(?<!\p{L})bitte\s+(?:sehr|schön|beachten|entschuldigen|verzeihen|nicht\s+zögern)(?!\p{L})/giu,
  /(?<![^.!?\n])[^.!?\n]*(?<!\p{L})если(?!\p{L})[^.!?\n]+(?:вопрос|что-то|что-нибудь|понадоб)[^.!?\n]*/giu,
  /(?<!\p{L})(?:по)?смотрите[^.!?\n]*вложени\p{L}*/giu,
  /(?<!\p{L})(?:прошу\s+прощения|прошу\s+извинить)(?!\p{L})/giu,
];
/** Characters of one sentence the request rules read: they search a sentence from every word, so a page-long one would take minutes. */
const REQUEST_SENTENCE_CHARS = 500;
const SENTENCE_START = String.raw`(?:^|[.!?;:\n])[\s\-*•]*(?:(?:and|then|also|so|und|dann)\s+)?`;
/** Plain-word requests in English, German and Russian: imperatives, "please ...", and indirect asks. */
const REQUEST_RES = [
  /\b(?:please|kindly)\s+\p{L}/iu,
  // eslint-disable-next-line regexp/no-super-linear-move -- the rules read at most 500 characters of a sentence
  new RegExp(String.raw`${SENTENCE_START}(?:send|resend|sign|return|confirm|review|approve|reply|respond|fill|complete|provide|share|forward|call|check|tell|give|let|update|upload|pay)\s+(?:me|us|it|them|this|that|the|your|over|out|in|back|to|and|receipt)\b`, "iu"),
  /\b(?:can|could|would) you\b|\b(?:i|we)(?: still| also| just)? need (?:you|your)\b|\b(?:great|grateful|good|nice|helpful|appreciate(?: it)?) if you\b|\b(?:waiting for|look(?:ing)? forward to) your (?:reply|answer|response|feedback|confirmation|decision)\b/iu,
  /(?<!\p{L})bitte\s+\p{L}/iu,
  // eslint-disable-next-line regexp/no-super-linear-move -- the rules read at most 500 characters of a sentence
  new RegExp(String.raw`${SENTENCE_START}(?:(?:schicken|senden|unterschreiben|unterzeichnen|bestätigen|prüfen|geben|teilen|füllen|leiten|rufen|melden)\s+sie|(?:schicke?|sende?|unterschreibe?|bestätige|prüfe?|gib|rufe?|melde)\s+(?:mir|mich|uns|dich|es|das|den|die))(?!\p{L})`, "iu"),
  /(?<!\p{L})(?:(?:können|könnten|würden)\s+sie|(?:kannst|könntest|würdest)\s+du|(?:brauchen?|benötigen?)\s+(?:noch\s+)?(?:ihre?n?|deine?n?|von\s+(?:ihnen|dir))|freuen?\s+(?:mich|uns)\s+(?:auf|über)\s+(?:ihre|deine))(?!\p{L})/iu,
  // "пришли", "вышли" and "перешли" are also past tense ("the papers arrived"), so the short form needs its object.
  /(?<!\p{L})(?:(?:пришли|вышли|перешли)(?:те|\s+(?:мне|нам))|(?:отправь|подпиши|подтверди|проверь|посмотри|сообщи|напиши|ответь|верни|заполни|позвони|перезвони|скинь|согласуй|укажи|передай|оплати|уточни|выбери)(?:те)?|дай(?:те)?\s+знать|прошу|просим|просьба)(?!\p{L})/iu,
  /(?<!\p{L})(?:(?:не\s+)?могли\s+бы\s+вы|(?:не\s+)?мог(?:ла)?\s+бы\s+ты|нуж(?:ен|на|но|ны)\s+(?:ваш|твой|твоя|от\s+(?:вас|тебя))\p{L}*|жд(?:у|[её]м)\s+(?:от\s+(?:вас|тебя)|ваш|тво)\p{L}*)/iu,
];

/**
 * The sender asks for something without a question mark ("Please sign and
 * return it"), in the sender's own words (above a forward).
 * shortcut: fixed word lists in three languages; a request in other words after
 * an answer to my question stays quiet. Extend the lists with a corpus row.
 */
export function makesRequest(text: string): boolean {
  const bounded = textAboveForward(text).replace(URL_RE, "").split(/(?<=[.!?\n])/u)
    .filter(s => s.trim() !== "").map(s => s.slice(0, REQUEST_SENTENCE_CHARS)).join("\n");
  const own = POLITE_RES.reduce((t, re) => t.replace(re, " "), bounded);
  return REQUEST_RES.some(re => re.test(own));
}

const ms = (iso: string) => Date.parse(iso);
const ageHours = (iso: string, now: Date) => (now.getTime() - ms(iso)) / HOUR;

function summaryLine(prefix: string, who: string | null, title: string): string {
  return `${prefix}${who ? ` ${who}` : ""}: "${title}"`.slice(0, 500);
}

/** Address part of a "Name <addr>" label, for tests and summaries. */
function emailOf(label: string | undefined | null): string | undefined {
  if (!label) return undefined;
  const t = label.trim();
  const open = t.lastIndexOf("<");
  if (open !== -1 && t.endsWith(">")) {
    const inner = t.slice(open + 1, -1);
    if (inner.includes("@") && !/[\s<>]/.test(inner)) return inner.toLowerCase();
  }
  return t.includes("@") && !t.includes(" ") ? t.toLowerCase() : undefined;
}

function spec(type: LoopType, who: { label: string | null; key: string | null }, prefix: string, title: string, since: MessageSignal, last: MessageSignal): LoopSpec {
  const email = emailOf(who.label);
  return {
    loopType: type,
    counterpartyLabel: who.label,
    counterpartyKey: who.key,
    ...(email ? { counterpartyEmail: email } : {}),
    summary: summaryLine(prefix, who.label, title),
    openedAt: since.at,
    lastActivityAt: last.at,
    evidenceAt: last.at,
  };
}

/** Pure verdict over a mail thread or a direct conversation. */
export function detectThread(thread: ThreadLoopSignals, now: Date, suppress: LoopSuppressions): ThreadVerdict {
  const messages = thread.messages.filter(m => Number.isFinite(ms(m.at)) && ms(m.at) > 0);

  // Substantive messages: machine mail is dropped, so is their thanks-only,
  // and so is my thanks-only answer to their open question.
  const substantive: MessageSignal[] = [];
  let theirQuestionPending = false;
  for (const m of messages) {
    if (m.machine) continue;
    if (!m.mine) {
      if (m.ack) continue;
      theirQuestionPending = m.question;
    } else if (theirQuestionPending && m.ack) {
      continue;
    } else {
      theirQuestionPending = false;
    }
    substantive.push(m);
  }
  if (substantive.length === 0) return { open: [], close: [] };

  const last = substantive[substantive.length - 1]!;
  const lastIsMine = last.mine;
  const close: LoopType[] = [lastIsMine ? "unanswered_inbound" : "unanswered_outbound"];

  // A promise is kept (or at least followed up) by a later message of mine.
  const promiseIdx = findLastIndex(substantive, m => m.mine && m.promise);
  const promiseKept = promiseIdx !== -1 && substantive.slice(promiseIdx + 1).some(m => m.mine);
  if (promiseKept) close.push("commitment_owed_by_me");

  // Their messages since my last one that ask for me: in a group chat the others talk to each other too. Where one
  // may be to me or not, a loop there is neither opened nor dropped.
  const theirs = substantive.slice(findLastIndex(substantive, m => m.mine) + 1);
  const asked = thread.kind === "chat" ? theirs.filter(m => m.toMe) : theirs;
  const also: Pick<ThreadVerdict, "drop"> = {
    ...(theirs.length > 0 && asked.length === 0 && !theirs.some(m => m.toUnknown) ? { drop: ["unanswered_inbound"] } : {}),
  };

  const someoneElse = substantive.some(m => !m.mine || (m.toKey !== undefined));
  if (!someoneElse) return { open: [], close, ...also };
  if (ageHours(last.at, now) > OPEN_WINDOW_DAYS * 24) return { open: [], close, ...also };
  const threadMuted = suppress.threads.has(thread.threadRef);
  const muted = (key: string | null) => threadMuted || (key !== null && suppress.senders.has(key));
  const lastOther = [...substantive].reverse().find(m => !m.mine);
  const counterpartyOfMine = (m: MessageSignal) =>
    m.toKey ? { label: m.to ?? null, key: m.toKey } : lastOther ? { label: lastOther.from, key: lastOther.fromKey } : null;

  // The trailing run: substantive messages since the last turn flip.
  let runStart = substantive.length - 1;
  while (runStart > 0 && substantive[runStart - 1]!.mine === lastIsMine) runStart--;
  const run = substantive.slice(runStart);
  const open: LoopSpec[] = [];

  const latest = asked.at(-1);
  if (latest !== undefined) {
    // Their answer to my question, asking nothing back in either form, is the end of the exchange.
    const before = substantive[runStart - 1];
    const answersMyAsk = before !== undefined && before.question && !asked.some(m => m.question || m.request);
    const owes = !answersMyAsk && !latest.bulk && latest.toMe
      && !(latest.category && !substantive.some(m => m.mine))
      && !muted(latest.fromKey);
    const since = asked.find(m => m.toMe) ?? latest;
    if (owes && ageHours(since.at, now) >= INBOUND_GRACE_HOURS) {
      open.push(spec("unanswered_inbound", { label: latest.from, key: latest.fromKey }, "Reply owed to", thread.title, since, latest));
    }
  } else if (lastIsMine && last.question) {
    const who = counterpartyOfMine(last);
    const since = run.find(m => m.question) ?? last;
    if (who && !muted(who.key) && ageHours(since.at, now) >= OUTBOUND_GRACE_HOURS) {
      open.push(spec("unanswered_outbound", who, "Waiting on", thread.title, since, last));
    }
  }

  if (promiseIdx !== -1 && !promiseKept) {
    const promise = substantive[promiseIdx]!;
    const who = counterpartyOfMine(promise);
    if (who && !muted(who.key) && ageHours(promise.at, now) >= PROMISE_GRACE_HOURS) {
      open.push({ ...spec("commitment_owed_by_me", who, "You promised", thread.title, promise, last), evidenceAt: promise.at });
    }
  }
  return { open, close, ...also };
}

/**
 * Pure verdict over a calendar event: an invitation I owe an answer to.
 * `changedAt` is when the event last changed in the brain; it stands for the
 * loop's activity, so a loop the owner closed reopens only after the event
 * itself changes again (a series' rolling list of occurrences is no change:
 * store.ts recordLoopThread). `tz` is the owner's time zone: a date without a
 * time is owed until that day ends there.
 */
export function detectCalendar(event: CalendarLoopSignals, now: Date, suppress: LoopSuppressions, changedAt: string = now.toISOString(), tz = "UTC"): CalendarVerdict {
  // Taken off the list, or the organiser: nobody waits for an answer, and a loop from before that goes.
  if (event.status === "cancelled" || event.myResponse === null || event.organizerMine) return { open: [], close: ["rsvp_owed"], closedBy: "cancelled" };
  // A series stays owed while any listed occurrence is still ahead.
  const next = nextCalendarStart(event, now, tz);
  if (next === null) return { open: [], close: ["rsvp_owed"], closedBy: "expired" };
  if (event.myResponse !== "needsaction") return { open: [], close: ["rsvp_owed"], closedBy: "reply" };
  if (suppress.threads.has(event.threadRef) || (event.organizerKey !== null && suppress.senders.has(event.organizerKey))) {
    return { open: [], close: [] };
  }
  const email = emailOf(event.organizer);
  return {
    open: [{
      loopType: "rsvp_owed",
      counterpartyLabel: event.organizer,
      counterpartyKey: event.organizerKey,
      ...(email ? { counterpartyEmail: email } : {}),
      summary: summaryLine("RSVP owed to", event.organizer, event.title),
      openedAt: changedAt,
      lastActivityAt: changedAt,
      evidenceAt: next,
      dueAt: next,
    }],
    close: [],
  };
}

function findLastIndex<T>(xs: readonly T[], pred: (x: T) => boolean): number {
  for (let i = xs.length - 1; i >= 0; i--) if (pred(xs[i]!)) return i;
  return -1;
}
