import { assertSqlAlias } from "../quarantine.ts";

/** The day it is, for every deadline: the UTC day, as the panel shows it, whatever clock the database is on. */
export const TODAY_SQL = "(now() AT TIME ZONE 'UTC')::date";

/** The fence stores free text: recognize only unambiguous ISO day/month ends. */
export function takeHorizonSql(column: string): string {
  if (!/^(?:[a-z_]+\.)?until_date$/.test(column)) throw new Error("invalid take horizon column");
  const raw = `btrim(${column})`;
  const first = `make_date(substring(${raw}, 1, 4)::int, substring(${raw}, 6, 2)::int, 1)`;
  const day = `(${first} + (substring(${raw}, 9, 2)::int - 1))`;
  return `CASE
    WHEN ${raw} ~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])$'
      THEN (${first} + interval '1 month' - interval '1 day')::date
    WHEN ${raw} ~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
      THEN CASE WHEN to_char(${day}, 'YYYY-MM-DD') = ${raw} THEN ${day} END
    ELSE NULL END`;
}

/** Where an unresolved take stands by its deadline; `resolved` is a result somebody recorded. */
export const TAKE_STATES = ["open", "overdue", "undated", "resolved"] as const;
export type TakeState = (typeof TAKE_STATES)[number];

/** A take in use that stands so. Nobody's deadline is guessed: one that cannot be read counts as none. */
export function takeStateSql(take: string, state: TakeState): string {
  assertSqlAlias(take);
  const day = takeHorizonSql(`${take}.until_date`);
  const open = `${take}.active AND ${take}.resolved_quality IS NULL`;
  if (state === "resolved") return `(${take}.active AND ${take}.resolved_quality IS NOT NULL)`;
  if (state === "undated") return `(${open} AND ${day} IS NULL)`;
  return `(${open} AND ${day} ${state === "overdue" ? "<" : ">="} ${TODAY_SQL})`;
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const YEAR = "(20\\d{2})";
const iso = (d: Date): string => d.toISOString().slice(0, 10);
const endOfMonth = (year: number, monthIndex: number): string => iso(new Date(Date.UTC(year, monthIndex + 1, 0)));

function validDay(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && iso(d) === s;
}

function addMonths(since: string, n: number): string {
  const d = new Date(`${since}T00:00:00Z`);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n + 1, 0));
  last.setUTCDate(Math.min(d.getUTCDate(), last.getUTCDate()));
  return iso(last);
}

const PATTERNS: Array<{ re: RegExp; day: (m: RegExpExecArray, since: string | null) => string | null }> = [
  // A time of day after the date could move it to another day: not read, and with it the year below is none.
  { re: /\bby (\d{4}-\d{2}-\d{2})(?![\dT-]| \d{1,2}:)/gi, day: (m) => validDay(m[1]!) ? m[1]! : null },
  { re: /\bbefore (\d{4}-\d{2}-\d{2})(?![\dT-]| \d{1,2}:)/gi, day: (m) => validDay(m[1]!) ? iso(new Date(Date.parse(`${m[1]}T00:00:00Z`) - 86_400_000)) : null },
  // A year that runs on ("by 2027/03/15", "by 2027-28", "before 2027-Q2") is no deadline at the end of that year.
  { re: new RegExp(`\\b(?:by|before) (?:(?:the )?end of )?(?:(?:q[1-4]|${MONTHS.join("|")}) )?${YEAR}(?:[-/\u2013]\\d|[ -]q[1-4]\\b)`, "gi"), day: () => null },
  { re: new RegExp(`\\bby (?:the )?end of q([1-4]) ${YEAR}\\b`, "gi"), day: (m) => endOfMonth(Number(m[2]), Number(m[1]) * 3 - 1) },
  { re: new RegExp(`\\bby (?:the )?end of ${YEAR}\\b`, "gi"), day: (m) => `${m[1]}-12-31` },
  { re: new RegExp(`\\bby q([1-4]) ${YEAR}\\b`, "gi"), day: (m) => endOfMonth(Number(m[2]), Number(m[1]) * 3 - 1) },
  { re: new RegExp(`\\bby (?:(?:the )?end of )?(${MONTHS.join("|")}) ${YEAR}\\b`, "gi"), day: (m) => endOfMonth(Number(m[2]), MONTHS.indexOf(m[1]!.toLowerCase())) },
  { re: new RegExp(`\\bbefore ${YEAR}\\b(?![,.]\\d)`, "gi"), day: (m) => `${Number(m[1]) - 1}-12-31` },
  { re: new RegExp(`\\bby ${YEAR}\\b(?![,.]\\d)`, "gi"), day: (m) => `${m[1]}-12-31` },
  { re: /\bwithin (\d{1,3}) (months?|years?)\b/gi, day: (m, since) => since !== null && validDay(since) ? addMonths(since, Number(m[1]) * (m[2]!.toLowerCase().startsWith("year") ? 12 : 1)) : null },
];

/** A deadline without a year, such as "by June" or "before the end of the quarter". */
const UNREAD = new RegExp(`\\b(?:by|before|within) (?:(?:the|a|next|this|end of|early|mid|late) ){0,4}(?:\\d{1,2}(?:st|nd|rd|th)? )?(?:${MONTHS.join("|")}|q[1-4]|spring|summer|autumn|winter|week|month|quarter|year)\\b`, "i");

/** The days a claim names as its deadline, and whether nothing about a deadline was left unread. */
function statedDays(claim: string, since: string | null): { days: string[]; clear: boolean } {
  let text = claim;
  let clear = true;
  const found = new Set<string>();
  for (const { re, day } of PATTERNS) {
    for (const m of text.matchAll(re)) {
      const date = day(m as RegExpExecArray, since);
      if (date === null) clear = false;
      else found.add(date);
    }
    // What one form has read is not read again by a wider one.
    text = text.replace(re, " ");
  }
  return { days: [...found], clear: clear && !UNREAD.test(text) };
}

/**
 * The deadline a claim states in its own words, as the last day it can come
 * true. Null when it states none or two different ones, when part of it cannot
 * be read, when it counts from a `since` (YYYY-MM-DD) that is not known, or
 * lies before the claim was made.
 */
export function parseStatedHorizon(claim: string, since: string | null): string | null {
  const { days, clear } = statedDays(claim, since);
  const day = clear && days.length === 1 ? days[0]! : null;
  return day !== null && since !== null && /^\d{4}(?:-\d{2}){0,2}$/.test(since) && day < since ? null : day;
}

/** Whether a claim names a day that has not passed, however unclear the rest of its deadline is. */
export const namesDayAhead = (claim: string, since: string | null, today: string): boolean => statedDays(claim, since).days.some((d) => d >= today);
