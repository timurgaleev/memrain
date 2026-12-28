/**
 * Who said what in a mail thread, checked in code after the loops extractor's
 * model answered (extract.ts): the mail counterpart of the conversation rules
 * (conversations.ts attributionHolds, decisionHolds).
 *
 * A thread page (connectors/render.ts renderMailThread) lists its messages as
 * "## Message N" sections, each opening with "From: <sender>"; the thread's
 * loop signals (loop_threads.signals, signals.ts) say, message by message,
 * whether the connected account sent it (`mine`). A quote belongs to the
 * earliest message whose own words (above a forward, outside "> " quoted
 * lines) hold it: a reply that quotes an earlier message does not make the
 * quoted sentence its own.
 *
 * Rules (precision over recall):
 *   - owed_by_me: the quote sits in a message the owner sent, says it in the
 *     first person, and does not name the owner (a sentence that does is about
 *     the owner, not by them);
 *   - owed_to_me: the quote sits in a message someone else sent;
 *   - decision_pending: someone else's message puts a choice to the owner ("do
 *     you want a refund or to wait?", "please approve"), or the owner's own
 *     message says they still have to decide. A question the owner asked the
 *     other side (a restock date, availability, a meeting they proposed) waits
 *     on the other side and is never the owner's decision.
 * A quote no message holds as its own, or a page whose sections do not match
 * its signals, counts for nobody.
 *
 * Deterministic and free: no model, no network.
 */
import { makesPromise, namesPromisedAct, textAboveForward } from "./detect.ts";
import { asks } from "./language.ts";
import { DECIDE_RE, MUST_DECIDE_RE, REPORTED_RE, WE_RE, YOU_RE, decisionMarked, has, mentionsOwner, ownerNamesSetting, OWNER_NAMES_KEY } from "./conversations.ts";

export interface MailTurn {
  /** The connected account sent it. */
  mine: boolean;
  /** ISO-8601 send time, where the signals carry one. */
  at?: string;
  /** The sender as the page shows it. */
  from: string;
  /** The sender's own words: above a forward or reply history, without "> " quoted lines. */
  text: string;
  /** The rest of the header block as the page shows it: To, Cc, Date, Attachments. */
  header: string;
}

/**
 * A line that opens the history a reply carries below the sender's words: the
 * renderer cuts the English "On ... wrote:", not every client's form.
 */
const REPLY_HISTORY_RE = new RegExp(`^(?:On .{4,200} wrote:|Am .{4,200} schrieb .{1,200}:|-{2,}\\s*(?:Original Message|Urspr\u00FCngliche Nachricht)\\s*-{2,}|(?:From|Von|${"\u041E\u0442"}):\\s.+|.{4,200} (?:${"\u043F\u0438\u0448\u0435\u0442|\u043D\u0430\u043F\u0438\u0441\u0430\u043B|\u043D\u0430\u043F\u0438\u0441\u0430\u043B\u0430"}):)$`, "iu");

/** The sender's own words of one message's text. */
function ownWords(text: string): string {
  const lines = textAboveForward(text).split("\n");
  const end = lines.findIndex((l) => REPLY_HISTORY_RE.test(l.trim()));
  return (end < 0 ? lines : lines.slice(0, end)).filter((l) => !/^\s*>/.test(l)).join("\n");
}

/**
 * The page's messages with who sent each, or null when the page and the
 * signals do not line up one to one: each message's heading and sender line,
 * as the renderer writes them, must appear exactly once and in order (a body
 * that imitates one makes the page unreadable, never someone else's).
 */
export function mailTurns(body: string, signals: unknown): MailTurn[] | null {
  const sig = (signals as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(sig) || sig.length === 0) return null;
  const at: Array<{ start: number; end: number; mine: boolean; from: string; sentAt?: string }> = [];
  for (let i = 0; i < sig.length; i++) {
    const s = sig[i] as { mine?: unknown; from?: unknown; at?: unknown } | null;
    if (typeof s?.mine !== "boolean" || typeof s.from !== "string") return null;
    const head = `## Message ${i + 1}\n\nFrom: ${s.from}\n`;
    const start = body.indexOf(head);
    if (start < 0 || body.includes(head, start + 1) || (i > 0 && start < at[i - 1]!.end)) return null;
    at.push({ start, end: start + head.length, mine: s.mine, from: s.from, ...(typeof s.at === "string" ? { sentAt: s.at } : {}) });
  }
  return at.map((h, i) => {
    const section = body.slice(h.end, at[i + 1]?.start ?? body.length);
    // The rest of the header block (To, Cc, Date, Attachments) ends at the first blank line.
    const blank = section.search(/\n[ \t]*\n/);
    return { mine: h.mine, ...(h.sentAt ? { at: h.sentAt } : {}), from: h.from, header: blank < 0 ? section : section.slice(0, blank), text: blank < 0 ? "" : ownWords(section.slice(blank).trim()) };
  });
}

/** The names the mailbox's owner goes by in this thread: the display names they send under, and MEMRAIN_OWNER_NAMES (pass an `env` without it for a member's mailbox: it names the brain's owner). */
export function mailOwnerNames(turns: readonly MailTurn[], env: NodeJS.ProcessEnv = process.env): string[] {
  const out = new Set(ownerNamesSetting(env[OWNER_NAMES_KEY]));
  for (const t of turns) {
    if (!t.mine) continue;
    // eslint-disable-next-line regexp/no-super-linear-move -- one mail's From line; 10,000 "<" take 65 ms
    const name = t.from.replace(/<[^>]*>/g, "").trim();
    if (name !== "" && !/[@/]/.test(name)) out.add(name);
  }
  return [...out];
}

const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").trim();

/** The message that said the quote: the earliest whose own words hold it; null when none does. */
export function mailQuoteTurn(quote: string, turns: readonly MailTurn[]): MailTurn | null {
  const q = norm(quote);
  if (q === "") return null;
  return turns.find((t) => norm(t.text).includes(q)) ?? null;
}

const sentences = (quote: string): string[] => quote.split(/(?<=[.!?])\s+/u).filter((s) => s.trim() !== "");

/** The sentences of a message. A plain-text mail wraps its lines: one that goes on in lower case is the same sentence. */
const messageSentences = (text: string): string[] => text.replace(/([^\n])\n(?=\p{Ll})/gu, "$1 ").split("\n").flatMap(sentences);

/** A quote's words alone: the same sentence cut before or after its punctuation reads the same. */
const bare = (s: string): string => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;

/** Whether two quotes are one sentence, or a part of it. */
export function sameSentence(a: string, b: string): boolean {
  const [x, y] = [bare(a), bare(b)];
  return x.trim() !== "" && y.trim() !== "" && (x.includes(y) || y.includes(x));
}

/**
 * The sentence the detector's promise rests on, in the owner's message sent
 * `at` (epoch ms); one that names what will be done before a bare "will do".
 * Null when no such message or sentence is on the page. Of a sentence that
 * makes two promises it is the clause of the one: a loop stands for one.
 */
export function promisedSentence(turns: readonly MailTurn[], at: number): string | null {
  const said = turns.filter((t) => t.mine && Date.parse(t.at ?? "") === at).flatMap((t) => messageSentences(t.text)).filter(makesPromise);
  const sentence = said.find(namesPromisedAct) ?? said[0];
  if (sentence === undefined) return null;
  const own = clauses(sentence);
  return (own.find(namesPromisedAct) ?? own.find(makesPromise) ?? sentence).trim();
}

/** "I", "we" as the one who acts, in English, German and Russian (escaped, see the scrub audit). */
const FIRST_PERSON_RE = new RegExp(` (?:i|we|ich|wir|${"\u044F|\u043C\u044B"}) `, "u");

/**
 * Russian verbs that say "I will" or "we will" without a pronoun, not negated.
 * shortcut: a fixed list of the verbs promises use, since the bare ending also fits nouns; add a verb when a real promise is missed.
 */
const PROMISE_VERBS_RU = (
  "\u043F\u043E\u0434\u043F\u0438\u0448\u0443|\u043F\u043E\u0434\u043F\u0438\u0448\u0435\u043C|\u043E\u0442\u043F\u0440\u0430\u0432\u043B\u044E|\u043E\u0442\u043F\u0440\u0430\u0432\u0438\u043C|\u043F\u0440\u0438\u0448\u043B\u044E|\u043F\u0440\u0438\u0448\u043B\u0435\u043C|\u043F\u0440\u0438\u0448\u043B\u0451\u043C|\u0432\u044B\u0448\u043B\u044E"
  + "|\u0432\u044B\u0448\u043B\u0435\u043C|\u043F\u0435\u0440\u0435\u0448\u043B\u044E|\u043F\u0435\u0440\u0435\u0448\u043B\u0435\u043C|\u043F\u0435\u0440\u0435\u0448\u043B\u0451\u043C|\u0441\u0434\u0435\u043B\u0430\u044E|\u0441\u0434\u0435\u043B\u0430\u0435\u043C|\u043F\u043E\u0434\u0433\u043E\u0442\u043E\u0432\u043B\u044E|\u043F\u043E\u0434\u0433\u043E\u0442\u043E\u0432\u0438\u043C"
  + "|\u043F\u043E\u0437\u0432\u043E\u043D\u044E|\u043F\u043E\u0437\u0432\u043E\u043D\u0438\u043C|\u043D\u0430\u043F\u0438\u0448\u0443|\u043D\u0430\u043F\u0438\u0448\u0435\u043C|\u043E\u0442\u0432\u0435\u0447\u0443|\u043E\u0442\u0432\u0435\u0442\u0438\u043C|\u043F\u0440\u043E\u0432\u0435\u0440\u044E|\u043F\u0440\u043E\u0432\u0435\u0440\u0438\u043C"
  + "|\u0437\u0430\u043A\u043E\u043D\u0447\u0443|\u0437\u0430\u043A\u043E\u043D\u0447\u0438\u043C|\u043F\u0435\u0440\u0435\u0434\u0430\u043C|\u043F\u0435\u0440\u0435\u0434\u0430\u0434\u0438\u043C|\u043E\u043F\u043B\u0430\u0447\u0443|\u043E\u043F\u043B\u0430\u0442\u0438\u043C|\u043F\u0435\u0440\u0435\u0432\u0435\u0434\u0443|\u043F\u0435\u0440\u0435\u0432\u0435\u0434\u0435\u043C"
  + "|\u043F\u0435\u0440\u0435\u0432\u0435\u0434\u0451\u043C|\u0437\u0430\u043A\u0430\u0436\u0443|\u0437\u0430\u043A\u0430\u0436\u0435\u043C|\u0443\u0442\u043E\u0447\u043D\u044E|\u0443\u0442\u043E\u0447\u043D\u0438\u043C|\u043F\u043E\u0441\u043C\u043E\u0442\u0440\u044E|\u043F\u043E\u0441\u043C\u043E\u0442\u0440\u0438\u043C|\u0441\u0432\u044F\u0436\u0443\u0441\u044C"
  + "|\u0441\u0432\u044F\u0436\u0435\u043C\u0441\u044F|\u0441\u043E\u043E\u0431\u0449\u0443|\u0441\u043E\u043E\u0431\u0449\u0438\u043C|\u0432\u0435\u0440\u043D\u0443\u0441\u044C|\u0432\u0435\u0440\u043D\u0435\u043C\u0441\u044F|\u0432\u0435\u0440\u043D\u0451\u043C\u0441\u044F|\u0441\u043A\u0438\u043D\u0443|\u0441\u043A\u0438\u043D\u0435\u043C"
  + "|\u0437\u0430\u0439\u043C\u0443\u0441\u044C|\u0437\u0430\u0439\u043C\u0435\u043C\u0441\u044F|\u0437\u0430\u0439\u043C\u0451\u043C\u0441\u044F|\u0438\u0441\u043F\u0440\u0430\u0432\u043B\u044E|\u0438\u0441\u043F\u0440\u0430\u0432\u0438\u043C|\u0434\u043E\u0431\u0430\u0432\u043B\u044E|\u0434\u043E\u0431\u0430\u0432\u0438\u043C|\u043E\u0431\u043D\u043E\u0432\u043B\u044E"
  + "|\u043E\u0431\u043D\u043E\u0432\u0438\u043C|\u0441\u043E\u0433\u043B\u0430\u0441\u0443\u044E|\u0441\u043E\u0433\u043B\u0430\u0441\u0443\u0435\u043C|\u043F\u0440\u0438\u043D\u0435\u0441\u0443|\u043F\u0440\u0438\u0432\u0435\u0437\u0443|\u043F\u0440\u0438\u0435\u0434\u0443|\u0431\u0443\u0434\u0443|\u0431\u0443\u0434\u0435\u043C"
);
export const PROMISE_VERB_RU_RE = new RegExp(`(?<! \u043D\u0435) (?:${PROMISE_VERBS_RU}) `, "u");

/** "I will", "we'll", "ich", a Russian promise verb: how a clause that makes a promise of its own begins. */
const PROMISING = `(?:(?:i|we)(?:['\\u2019]ll| will|['\\u2019]m going to| am going to|['\\u2019]re going to| are going to)|let me|ich|wir|werde|(?:\u044F |\u043C\u044B )?(?:${PROMISE_VERBS_RU}))(?!\\p{L})`;
const PROMISING_RE = new RegExp(`(?<!\\p{L})${PROMISING}`, "iu");
const NEXT_CLAUSE_RE = new RegExp(`(?:[,;] ?(?:(?:and|und|\u0438|but|aber|\u043D\u043E|\u0430) )?|\\s(?:and|und|\u0438|but|aber|\u043D\u043E|\u0430) )(?:(?:also|then|auch|dann|\u0442\u0430\u043A\u0436\u0435|\u043F\u043E\u0442\u043E\u043C) )?(?=${PROMISING})`, "giu");

/**
 * The promises one quoted sentence makes, a clause each ("I will send the deck
 * and I will settle the taxi"), as it writes them; the whole quote when it
 * makes one.
 */
export function clauses(quote: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (const m of quote.matchAll(NEXT_CLAUSE_RE)) {
    if (!PROMISING_RE.test(quote.slice(start, m.index))) continue;
    out.push(quote.slice(start, m.index));
    start = m.index + m[0].length;
  }
  return [...out, quote.slice(start)];
}

/** Whether `other` leaves out no promise `quote` makes. */
export const covers = (other: readonly string[], quote: string): boolean => clauses(quote).every((c) => other.some((o) => sameSentence(o, c)));

/** A sentence that leaves out the "I": "Will send the deck", "Thanks, will do", "Werde es schicken"; not a question, a "will not" or someone called Will. */
const NO_SUBJECT_RE = /^(?:(?:thanks|thank you|ok|okay|sure|yes|great|perfect|danke)[,!]? )?(?:will (?!(?:not|never|you|he|she|it|they|we|i|the|this|that|there|be|will|have|has|had|is|was) )(?!\p{L}*[^s\W]s )\p{Ll}+ |werde (?!nicht |nie ))/u;

/** Whether a whole sentence of the message that holds the quote starts without its subject, as only the writer does of themselves. */
function subjectLeftOut(quote: string, text: string): boolean {
  const q = norm(quote);
  return messageSentences(text).some((s) => {
    const n = norm(s);
    return !n.endsWith("?") && (q.includes(n) || n.includes(q)) && NO_SUBJECT_RE.test(`${n.replace(/(?<![.!])[.!]+$/, "")} `) && !/\b[Ww]ill\s+\p{Lu}/u.test(s);
  });
}

/** Hearsay: "I heard the supplier will ship", "they wrote that". */
const HEARSAY_RE = new RegExp(` (?:heard|hear|wrote|writes|mentioned|informed|geh\u00F6rt|schrieb|schreibt|laut|${"\u0441\u043B\u044B\u0448\u0430\u043B|\u043F\u0438\u0448\u0443\u0442|\u043F\u0438\u0441\u0430\u043B"}) `, "u");

const reported = (s: string): boolean => has(REPORTED_RE, s) || has(HEARSAY_RE, s);

/**
 * The reader asked for their own choice: "you" followed within two words by a
 * verb of wanting, choosing or approving ("do you want", "would you prefer",
 * "can you approve"), or such a verb right before it ("m\u00F6chten Sie").
 * "Do you know when our team will approve" and "do you think they approve" ask
 * for information, not a choice.
 */
const YOU_CHOOSE_RE = new RegExp(` (?:(?:you|du|sie|ihr|${"\u0432\u044B|\u0442\u044B"})(?: (?!(?:we|they|he|she|wir|er|man|\u043C\u044B|\u043E\u043D\u0438|\u043E\u043D|\u043E\u043D\u0430) )[\\p{L}\\p{N}]+){0,2} (?:want|prefer|like|decide|choose|pick|approve|agree|accept|m\u00F6chten|m\u00F6chtest|wollen|willst|bevorzugen|entscheiden|w\u00E4hlen|ausw\u00E4hlen|freigeben|zustimmen|einverstanden|${(
  "\u0445\u043E\u0442\u0438\u0442\u0435|\u0445\u043E\u0447\u0435\u0448\u044C|\u043F\u0440\u0435\u0434\u043F\u043E\u0447\u0438\u0442\u0430\u0435\u0442\u0435|\u0440\u0435\u0448\u0438\u0442\u0435"
  + "|\u0432\u044B\u0431\u0435\u0440\u0438\u0442\u0435|\u0432\u044B\u0431\u0435\u0440\u0435\u0442\u0435|\u0441\u043E\u0433\u043B\u0430\u0441\u043D\u044B|\u0443\u0442\u0432\u0435\u0440\u0434\u0438\u0442\u0435"
)})|(?:m\u00F6chten|m\u00F6chtest|wollen|willst|bevorzugen|w\u00FCnschen) (?:sie|du|ihr))(?= )`, "u");

/** "Please approve", "bitte entscheiden": a request put to the reader without a "you". */
const PLEASE_RE = new RegExp(` (?:please|kindly|bitte|${"\u043F\u043E\u0436\u0430\u043B\u0443\u0439\u0441\u0442\u0430"}) `, "u");

/** "Do you want to know when ...": a wish for information, not a choice. */
const WANT_INFO_RE = new RegExp(` (?:(?:want|like|wish) to (?:know|learn|hear|see|find out|be informed)|(?:m\u00F6chten|m\u00F6chtest|wollen|willst) [\\p{L} ]{0,30}(?:wissen|erfahren|informiert)|${(
  "(?:\u0445\u043E\u0442\u0438\u0442\u0435|\u0445\u043E\u0447\u0435\u0448\u044C) (?:\u0437\u043D\u0430\u0442\u044C|\u0443\u0437\u043D\u0430\u0442\u044C)"
)}) `, "u");

/**
 * Whether a promise's direction agrees with who wrote its quote: the owner's
 * own, in the first person (said or left out) and without the owner's name, in a message the
 * owner sent; one made to the owner, in a message someone else sent. `byWords`
 * false (a language without word rules, language.ts): the first person is not
 * looked for, a retold promise counts in neither direction.
 */
export function mailAttributionHolds(
  type: "commitment_owed_by_me" | "commitment_owed_to_me", quote: string, turns: readonly MailTurn[] | null, names: readonly string[], byWords = true,
): boolean {
  const turn = turns === null ? null : mailQuoteTurn(quote, turns);
  if (turn === null) return false;
  if (!byWords) return turn.mine === (type === "commitment_owed_by_me") && !reported(quote) && !(turn.mine && mentionsOwner(quote, names));
  if (type === "commitment_owed_to_me") return !turn.mine;
  return turn.mine && (has(FIRST_PERSON_RE, quote) || has(PROMISE_VERB_RU_RE, quote) || subjectLeftOut(quote, turn.text)) && !reported(quote) && !mentionsOwner(quote, names);
}

/**
 * Whether a pending decision from mail waits on the owner: a sentence of
 * someone else's message that asks the owner ("you") to choose, decide or
 * approve, and is not a statement about the sender's own side ("we still have
 * to decide"); or a sentence of the owner's own message saying they, not the
 * other side, still have to decide. `byWords` false: someone else's message, or
 * a sentence of the owner's that asks nothing, and nobody else's words retold.
 */
export function mailDecisionHolds(quote: string, turns: readonly MailTurn[] | null, byWords = true): boolean {
  const turn = turns === null ? null : mailQuoteTurn(quote, turns);
  if (turn === null) return false;
  if (!byWords) return !(turn.mine && asks(quote)) && !reported(quote);
  if (!decisionMarked(quote)) return false;
  if (turn.mine) return sentences(quote).some((s) => has(MUST_DECIDE_RE, s) && has(FIRST_PERSON_RE, s) && !has(YOU_RE, s) && !reported(s));
  return sentences(quote).some((s) => decisionMarked(s)
    && ((has(YOU_CHOOSE_RE, s) && !has(WANT_INFO_RE, s))
      || (!has(WE_RE, s) && ((has(MUST_DECIDE_RE, s) && has(YOU_RE, s)) || (has(PLEASE_RE, s) && has(DECIDE_RE, s)))))
    && (asks(s) || !has(WE_RE, s)));
}
