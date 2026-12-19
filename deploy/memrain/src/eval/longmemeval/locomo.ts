/**
 * LoCoMo conversations (`locomo10.json`) converted into the LongMemEval
 * record format that `memrain eval longmemeval --dataset PATH` reads, so the
 * same harness (retrieval-only or judged) runs unchanged on LoCoMo.
 *
 * One question per QA, except category 5 (adversarial: it has no evidence).
 * The haystack is the QA's whole conversation; `answer_session_ids` are the
 * sessions that hold the QA's evidence dialog ids (`D3:5` is session 3).
 * Session ids are stable per conversation (`conv-44_s3`). A turn keeps its
 * speaker's name as its role, so a rendered session reads `**Audrey:** ...`;
 * a shared photo appends its caption. Dates use the LongMemEval format
 * (`2023/03/27 (Mon) 13:10`), and the question date is the last session's.
 *
 * The sealed conversations are the holdout: they convert only with
 * `custodian: true`, so a development run never reads them.
 */

export const LOCOMO_SEALED_CONVERSATIONS: readonly string[] = ["conv-26", "conv-30", "conv-41", "conv-42", "conv-43", "conv-49", "conv-50"];

export const LOCOMO_CATEGORIES: Record<number, string> = { 1: "multi-hop", 2: "temporal", 3: "open-domain", 4: "single-hop" };

interface LocomoTurn { speaker: string; dia_id: string; text: string; blip_caption?: string }
interface LocomoQa { question: string; answer?: string | number; evidence?: string[]; category: number }
export interface LocomoSample { sample_id: string; conversation: Record<string, unknown>; qa: LocomoQa[] }

/** One record in the LongMemEval file format (dataset.ts parseDataset). */
export interface ConvertedQuestion {
  question_id: string;
  question_type: string;
  question: string;
  answer: string;
  question_date: string;
  haystack_session_ids: string[];
  haystack_dates: string[];
  haystack_sessions: { role: string; content: string }[][];
  answer_session_ids: string[];
}

export interface LocomoConversion {
  questions: ConvertedQuestion[];
  /** Per conversation: QAs skipped as adversarial or for lack of usable evidence. */
  skipped: Record<string, { adversarial: number; no_evidence: number }>;
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** `1:10 pm on 27 March, 2023` -> `2023/03/27 (Mon) 13:10`. */
export function locomoDate(raw: string): string {
  const m = raw.trim().match(/^(\d{1,2}):(\d{2})\s*([ap]m) on (\d{1,2}) ([a-z]+),? (\d{4})$/i);
  const month = m ? MONTHS.indexOf(m[5]!.toLowerCase()) : -1;
  if (!m || month < 0) throw new Error(`unrecognized LoCoMo session date: ${JSON.stringify(raw)}`);
  const hour = (Number(m[1]) % 12) + (m[3]!.toLowerCase() === "pm" ? 12 : 0);
  const day = Number(m[4]);
  const year = Number(m[6]);
  const weekday = DAYS[new Date(Date.UTC(year, month, day)).getUTCDay()];
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${year}/${pad(month + 1)}/${pad(day)} (${weekday}) ${pad(hour)}:${m[2]}`;
}

export function convertLocomo(
  samples: readonly LocomoSample[],
  conversations: readonly string[],
  opts: { custodian?: boolean } = {},
): LocomoConversion {
  if (conversations.length === 0) throw new Error("no conversations requested: pass an explicit conversation list");
  const sealed = conversations.filter((c) => LOCOMO_SEALED_CONVERSATIONS.includes(c));
  if (sealed.length > 0 && !opts.custodian) {
    throw new Error(`${sealed.join(", ")} ${sealed.length === 1 ? "is" : "are"} in the sealed LoCoMo split; only a custodian run (--custodian) converts it`);
  }
  const byId = new Map(samples.map((s) => [s.sample_id, s]));
  const unknown = conversations.filter((c) => !byId.has(c));
  if (unknown.length > 0) throw new Error(`conversation(s) not in the input: ${unknown.join(", ")}`);

  const out: LocomoConversion = { questions: [], skipped: {} };
  for (const convId of conversations) {
    const sample = byId.get(convId)!;
    const conv = sample.conversation;
    const numbers = Object.keys(conv)
      .map((k) => k.match(/^session_(\d+)$/)?.[1])
      .filter((n): n is string => n !== undefined)
      .map(Number)
      .sort((a, b) => a - b);
    if (numbers.length === 0) throw new Error(`${convId} has no sessions`);
    const sessionIds = numbers.map((n) => `${convId}_s${n}`);
    const dates = numbers.map((n) => locomoDate(String(conv[`session_${n}_date_time`] ?? "")));
    const sessions = numbers.map((n) => (conv[`session_${n}`] as LocomoTurn[]).map((t) => ({
      role: t.speaker,
      content: t.blip_caption ? `${t.text} [shares ${t.blip_caption}]` : t.text,
    })));
    const skipped = { adversarial: 0, no_evidence: 0 };
    sample.qa.forEach((qa, i) => {
      if (qa.category === 5) {
        skipped.adversarial++;
        return;
      }
      const gold = [...new Set((qa.evidence ?? []).map((e) => e.match(/^D(\d+):/)?.[1]).filter((n): n is string => n !== undefined).map(Number))]
        .filter((n) => numbers.includes(n))
        .sort((a, b) => a - b)
        .map((n) => `${convId}_s${n}`);
      if (gold.length === 0) {
        skipped.no_evidence++;
        return;
      }
      out.questions.push({
        question_id: `${convId}_q${i}`,
        question_type: LOCOMO_CATEGORIES[qa.category] ?? `category-${qa.category}`,
        question: qa.question,
        answer: String(qa.answer ?? ""),
        question_date: dates[dates.length - 1]!,
        haystack_session_ids: sessionIds,
        haystack_dates: dates,
        haystack_sessions: sessions,
        answer_session_ids: gold,
      });
    });
    out.skipped[convId] = skipped;
  }
  return out;
}
