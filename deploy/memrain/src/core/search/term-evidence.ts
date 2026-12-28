/**
 * Signals that tell an agent how far the returned rows cover its query.
 *
 * - `missingFromResults`: the query's content words that no returned row holds
 *   (title or text, case-insensitive, at the start of a word so `deploy` is
 *   found in `deployment`). Computed only over the rows the caller receives,
 *   so it reveals nothing the rows do not. It is not proof that the brain lacks
 *   the word; `termPageCounts` answers that for the operator.
 * - `filterHint`: the query names a date the time parser could not turn into a
 *   range, and no since/until was passed: suggest the filter.
 */
import { foldAccents } from "./accent-fold.ts";
import { RELAXED_STOPWORDS } from "./keyword.ts";
import { parseQueryTimeRange } from "./time-range.ts";

/** Content words evaluated per call. */
export const MAX_TERMS = 12;

const SHORT_STOPWORDS = new Set(["a", "an", "of", "to", "in", "on", "at", "by", "is", "it", "or", "as", "be", "do", "if", "me", "my", "no", "so", "up", "we", "us", "im"]);

/** The query's distinct content words, in order, lowercased; stopwords and one-letter words dropped. */
export function queryContentTerms(query: string): string[] {
  const words = query.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_.'-]*/gu) ?? [];
  const out: string[] = [];
  for (const raw of words) {
    let end = raw.length;
    while (end > 0 && "'.-".includes(raw[end - 1]!)) end--;
    const w = raw.slice(0, end).replace(/'s$/u, "");
    if (w.length < 2 || SHORT_STOPWORDS.has(w) || RELAXED_STOPWORDS.has(w) || out.includes(w)) continue;
    out.push(w);
    if (out.length >= MAX_TERMS) break;
  }
  return out;
}

const isWordChar = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

function holdsWordStart(hay: string, term: string): boolean {
  let from = 0;
  for (;;) {
    const at = hay.indexOf(term, from);
    if (at < 0) return false;
    if (!isWordChar(hay[at - 1])) return true;
    from = at + 1;
  }
}

/** Content words of `query` that none of `rows` holds (every word when there are no rows). */
export function missingFromResults(query: string, rows: ReadonlyArray<{ content?: string | null; title?: string | null }>): string[] {
  const hays = rows.map((r) => `${r.title ?? ""}\n${r.content ?? ""}`.normalize("NFKC")).map((h) => foldAccents(h).toLowerCase());
  return queryContentTerms(query).filter((t) => !hays.some((h) => holdsWordStart(h, foldAccents(t))));
}

const DATE_WORDS = /\b(?:199\d|20[0-3]\d|q[1-4]|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|today|yesterday|ago|(?:last|this|past|next) (?:week|month|quarter|year))\b/i;

export interface FilterHint {
  filter: "since/until";
  why: string;
}

/** A hint to pass since/until when the query names a date the search did not turn into a range. */
export function filterHint(query: string, referenceDay: string, filtered: { since?: string | undefined; until?: string | undefined }): FilterHint | undefined {
  if (filtered.since || filtered.until || !DATE_WORDS.test(query)) return undefined;
  if (parseQueryTimeRange(query, referenceDay) !== null) return undefined;
  return {
    filter: "since/until",
    why: "The query names a date the search did not read as a time range, so results from any date were ranked. Pass since and until (an ISO date or 7d / 2w / 1y) to bound them.",
  };
}
