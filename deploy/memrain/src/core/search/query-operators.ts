/**
 * Inline exclusions in a search query: `-word` and `-"a phrase"`.
 *
 * The parser splits the caller's text into the positive query (what the
 * keyword, vector, title and relational arms search for, so an excluded word
 * is never embedded or matched) and the exclusions, which then drop every
 * returned row whose title or chunk text holds one. A row is a chunk: another
 * chunk of the same page that never says the word can still come back.
 *
 * Kept positive on purpose: `-5`, `-3.14`, `--flag`, `-#tag`, `-@handle`, a
 * lone `-`, short flags (`-a`, `-it`), `-the`-style stopwords, interior hyphens
 * (`covid-19`, `e-mail`) and quoted text. Only a dash at the start of a token,
 * followed by a word of three or more characters, excludes.
 */
import { OperationError } from "../operation-error.ts";
import { RELAXED_STOPWORDS } from "./keyword.ts";

export const MAX_EXCLUSIONS = 16;
/** A shorter `-xy` stays a literal (a flag such as `-it`); `-"xy"` still excludes it. */
export const MIN_EXCLUDED_TERM_CHARS = 3;
export const MAX_EXCLUSION_CHARS = 128;

export interface ParsedQueryOperators {
  /** The query with every exclusion removed; what the arms search for. */
  cleanQuery: string;
  excludeTerms: string[];
  excludePhrases: string[];
  hasExclusions: boolean;
}

const NEG_TERM_START = /^[\p{L}_]/u;
const TRAILING_PUNCT = new Set([",", ";", ":", "!", "?", "."]);

function stripTrailingPunct(t: string): string {
  let end = t.length;
  while (end > 0 && TRAILING_PUNCT.has(t[end - 1]!)) end--;
  return t.slice(0, end);
}

function normalize(raw: string): string {
  return raw.normalize("NFKC").replace(/[\u201C\u201D\u201E\u00AB\u00BB]/g, "\"");
}

/** Split `raw` into the positive query and its exclusions. Never throws; see {@link parseSearchExclusions}. */
export function parseQueryOperators(raw: string): ParsedQueryOperators {
  const s = normalize(raw);
  const positives: string[] = [];
  const excludeTerms: string[] = [];
  const excludePhrases: string[] = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/u.test(s[i]!)) i++;
    if (i >= s.length) break;
    if (s[i] === "-" && s[i + 1] === "\"") {
      const end = s.indexOf("\"", i + 2);
      if (end > i + 2) {
        const phrase = s.slice(i + 2, end).replace(/\s+/g, " ").trim();
        if (phrase) excludePhrases.push(phrase);
        i = end + 1;
        continue;
      }
    }
    if (s[i] === "\"") {
      const end = s.indexOf("\"", i + 1);
      const stop = end < 0 ? s.length : end + 1;
      positives.push(s.slice(i, stop));
      i = stop;
      continue;
    }
    let j = i;
    while (j < s.length && !/\s/u.test(s[j]!)) j++;
    const token = s.slice(i, j);
    i = j;
    if (token.length > 1 && token[0] === "-" && NEG_TERM_START.test(token.slice(1))) {
      const term = stripTrailingPunct(token.slice(1));
      // `-a`, `-it`, `-m` read as command flags far more often than as words to
      // drop, and a stopword excluded would empty the result: both stay literal.
      if (term.length >= MIN_EXCLUDED_TERM_CHARS && !RELAXED_STOPWORDS.has(term.toLowerCase())) {
        excludeTerms.push(term);
        continue;
      }
    }
    positives.push(token);
  }
  return {
    cleanQuery: positives.join(" ").trim(),
    excludeTerms: [...new Set(excludeTerms)],
    excludePhrases: [...new Set(excludePhrases)],
    hasExclusions: excludeTerms.length + excludePhrases.length > 0,
  };
}

/**
 * {@link parseQueryOperators} for a caller-typed query: refuses a query that is
 * only exclusions, more than {@link MAX_EXCLUSIONS} of them, or one longer than
 * {@link MAX_EXCLUSION_CHARS}.
 */
export function parseSearchExclusions(raw: string, tool: string): ParsedQueryOperators {
  const ops = parseQueryOperators(raw);
  if (!ops.hasExclusions) return ops;
  checkExclusionLimits(ops, tool);
  if (!ops.cleanQuery || !/[\p{L}\p{N}]/u.test(ops.cleanQuery)) {
    throw new OperationError("invalid_params", `${tool}: the query has only exclusions`, "Add at least one word to search for, e.g. `deploy -staging`.");
  }
  return ops;
}

/** Refuses more than {@link MAX_EXCLUSIONS} exclusions or one longer than {@link MAX_EXCLUSION_CHARS}. */
export function checkExclusionLimits(ops: ParsedQueryOperators, tool: string): void {
  const all = [...ops.excludeTerms, ...ops.excludePhrases];
  if (all.length > MAX_EXCLUSIONS) {
    throw new OperationError("invalid_params", `${tool}: at most ${MAX_EXCLUSIONS} exclusions (-word / -"phrase")`, "Drop some exclusions or narrow with filters instead.");
  }
  if (all.some((t) => t.length > MAX_EXCLUSION_CHARS)) {
    throw new OperationError("invalid_params", `${tool}: an exclusion is longer than ${MAX_EXCLUSION_CHARS} characters`, "Shorten the excluded word or phrase.");
  }
}

/** The exclusions of both, or undefined when neither has any. */
export function mergeExclusions(a: ParsedQueryOperators, b: ParsedQueryOperators): ParsedQueryOperators | undefined {
  if (!a.hasExclusions && !b.hasExclusions) return undefined;
  return {
    cleanQuery: a.cleanQuery,
    excludeTerms: [...new Set([...a.excludeTerms, ...b.excludeTerms])],
    excludePhrases: [...new Set([...a.excludePhrases, ...b.excludePhrases])],
    hasExclusions: true,
  };
}

const isWordChar = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

/** `needle` occurs in `hay` with no letter or digit touching either end. */
function containsWordBounded(hay: string, needle: string): boolean {
  let from = 0;
  for (;;) {
    const at = hay.indexOf(needle, from);
    if (at < 0) return false;
    const before = at > 0 ? hay[at - 1] : undefined;
    const after = hay[at + needle.length];
    if ((!isWordChar(needle[0]) || !isWordChar(before)) && (!isWordChar(needle.at(-1)) || !isWordChar(after))) return true;
    from = at + 1;
  }
}

/** True when `text` holds an excluded word (whole word, case-insensitive) or phrase (whitespace folded). */
export function matchesExclusion(text: string | null | undefined, ops: ParsedQueryOperators | undefined): boolean {
  if (!ops?.hasExclusions || !text) return false;
  const hay = text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
  return [...ops.excludeTerms, ...ops.excludePhrases].some((t) => {
    const needle = t.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
    return needle !== "" && containsWordBounded(hay, needle);
  });
}

/** Rows whose title and text hold no exclusion. */
export function dropExcludedRows<T extends { content?: string | null; title?: string | null }>(rows: readonly T[], ops: ParsedQueryOperators | undefined): T[] {
  if (!ops?.hasExclusions) return [...rows];
  return rows.filter((r) => !matchesExclusion(r.title, ops) && !matchesExclusion(r.content, ops));
}
