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
import { textAboveForward } from "./detect.ts";
import { DECIDE_RE, MUST_DECIDE_RE, REPORTED_RE, WE_RE, YOU_RE, decisionMarked, has, mentionsOwner, ownerNamesSetting, OWNER_NAMES_KEY } from "./conversations.ts";

export interface MailTurn {
  /** The connected account sent it. */
  mine: boolean;
  /** The sender as the page shows it. */
  from: string;
  /** The sender's own words: above a forward or reply history, without "> " quoted lines. */
  text: string;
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
  const at: Array<{ start: number; end: number; mine: boolean; from: string }> = [];
  for (let i = 0; i < sig.length; i++) {
    const s = sig[i] as { mine?: unknown; from?: unknown } | null;
    if (typeof s?.mine !== "boolean" || typeof s.from !== "string") return null;
    const head = `## Message ${i + 1}\n\nFrom: ${s.from}\n`;
    const start = body.indexOf(head);
    if (start < 0 || body.indexOf(head, start + 1) >= 0 || (i > 0 && start < at[i - 1]!.end)) return null;
    at.push({ start, end: start + head.length, mine: s.mine, from: s.from });
  }
  return at.map((h, i) => {
    const section = body.slice(h.end, at[i + 1]?.start ?? body.length);
    // The rest of the header block (To, Cc, Date, Attachments) ends at the first blank line.
    const blank = section.search(/\n[ \t]*\n/);
    return { mine: h.mine, from: h.from, text: blank < 0 ? "" : ownWords(section.slice(blank).trim()) };
  });
}

/** The names the owner goes by in this thread: the display names they send under, and MEMRAIN_OWNER_NAMES. */
export function mailOwnerNames(turns: readonly MailTurn[], env: NodeJS.ProcessEnv = process.env): string[] {
  const out = new Set(ownerNamesSetting(env[OWNER_NAMES_KEY]));
  for (const t of turns) {
    if (!t.mine) continue;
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

/** "I", "we" as the one who acts, in English, German and Russian (escaped, see the scrub audit). */
const FIRST_PERSON_RE = new RegExp(` (?:i|we|ich|wir|${"\u044F|\u043C\u044B"}) `, "u");

/** Hearsay: "I heard the supplier will ship", "they wrote that". */
const HEARSAY_RE = new RegExp(` (?:heard|hear|wrote|writes|mentioned|informed|geh\u00F6rt|schrieb|schreibt|laut|${"\u0441\u043B\u044B\u0448\u0430\u043B|\u043F\u0438\u0448\u0443\u0442|\u043F\u0438\u0441\u0430\u043B"}) `, "u");

const reported = (s: string): boolean => has(REPORTED_RE, s) || has(HEARSAY_RE, s);

/**
 * The reader asked for their own choice: "you" followed within two words by a
 * verb of wanting, choosing or approving ("do you want", "would you prefer",
 * "can you approve"), or such a verb right before it ("m\u00F6chten Sie").
 * "Do you know when our team will approve" asks for information, not a choice.
 */
const YOU_CHOOSE_RE = new RegExp(` (?:(?:you|du|sie|ihr|${"\u0432\u044B|\u0442\u044B"})(?: [\\p{L}\\p{N}]+){0,2} (?:want|prefer|like|decide|choose|pick|approve|agree|accept|m\u00F6chten|m\u00F6chtest|wollen|willst|bevorzugen|entscheiden|w\u00E4hlen|ausw\u00E4hlen|freigeben|zustimmen|einverstanden|${(
  "\u0445\u043E\u0442\u0438\u0442\u0435|\u0445\u043E\u0447\u0435\u0448\u044C|\u043F\u0440\u0435\u0434\u043F\u043E\u0447\u0438\u0442\u0430\u0435\u0442\u0435|\u0440\u0435\u0448\u0438\u0442\u0435"
  + "|\u0432\u044B\u0431\u0435\u0440\u0438\u0442\u0435|\u0441\u043E\u0433\u043B\u0430\u0441\u043D\u044B|\u0443\u0442\u0432\u0435\u0440\u0434\u0438\u0442\u0435"
)})|(?:m\u00F6chten|m\u00F6chtest|wollen|willst|bevorzugen|w\u00FCnschen) (?:sie|du|ihr))(?= )`, "u");

/** "Please approve", "bitte entscheiden": a request put to the reader without a "you". */
const PLEASE_RE = new RegExp(` (?:please|kindly|bitte|${"\u043F\u043E\u0436\u0430\u043B\u0443\u0439\u0441\u0442\u0430"}) `, "u");

/** "Do you want to know when ...": a wish for information, not a choice. */
const WANT_INFO_RE = new RegExp(` (?:(?:want|like|wish) to (?:know|learn|hear|see|find out|be informed)|(?:m\u00F6chten|m\u00F6chtest|wollen|willst) [\\p{L} ]{0,30}(?:wissen|erfahren|informiert)|${(
  "(?:\u0445\u043E\u0442\u0438\u0442\u0435|\u0445\u043E\u0447\u0435\u0448\u044C) (?:\u0437\u043D\u0430\u0442\u044C|\u0443\u0437\u043D\u0430\u0442\u044C)"
)}) `, "u");

const sentences = (quote: string): string[] => quote.split(/(?<=[.!?])\s+/u).filter((s) => s.trim() !== "");

/**
 * Whether a promise's direction agrees with who wrote its quote: the owner's
 * own, in the first person and without the owner's name, in a message the
 * owner sent; one made to the owner, in a message someone else sent.
 */
export function mailAttributionHolds(
  type: "commitment_owed_by_me" | "commitment_owed_to_me", quote: string, turns: readonly MailTurn[] | null, names: readonly string[],
): boolean {
  const turn = turns === null ? null : mailQuoteTurn(quote, turns);
  if (turn === null) return false;
  if (type === "commitment_owed_to_me") return !turn.mine;
  return turn.mine && has(FIRST_PERSON_RE, quote) && !reported(quote) && !mentionsOwner(quote, names);
}

/**
 * Whether a pending decision from mail waits on the owner: a sentence of
 * someone else's message that asks the owner ("you") to choose, decide or
 * approve, and is not a statement about the sender's own side ("we still have
 * to decide"); or a sentence of the owner's own message saying they, not the
 * other side, still have to decide.
 */
export function mailDecisionHolds(quote: string, turns: readonly MailTurn[] | null): boolean {
  const turn = turns === null ? null : mailQuoteTurn(quote, turns);
  if (turn === null || !decisionMarked(quote)) return false;
  if (turn.mine) return sentences(quote).some((s) => has(MUST_DECIDE_RE, s) && has(FIRST_PERSON_RE, s) && !has(YOU_RE, s) && !reported(s));
  return sentences(quote).some((s) => decisionMarked(s)
    && ((has(YOU_CHOOSE_RE, s) && !has(WANT_INFO_RE, s))
      || (!has(WE_RE, s) && ((has(MUST_DECIDE_RE, s) && has(YOU_RE, s)) || (has(PLEASE_RE, s) && has(DECIDE_RE, s)))))
    && (s.includes("?") || !has(WE_RE, s)));
}
