/**
 * The time frame think reads in: today's date (or a caller-supplied reference
 * date) in the brain's timezone, and the content date of each gathered page.
 * Relative time words in the question ("last month") resolve against the
 * reference date; relative words inside a page resolve against that page's
 * date.
 *
 * Only content dates reach the model. A document whose effective date fell
 * back to its row timestamps (source 'fallback' or NULL) carries no date: that
 * time says when the row was written, not when the content happened.
 *
 * Pure apart from the MEMRAIN_TIMEZONE read in `thinkTimeZone`.
 */
import { validTimeZone } from "../local-time.ts";

export interface ThinkTemporalContext {
  /** YYYY-MM-DD in `timeZone`. */
  referenceDate: string;
  /** IANA zone from MEMRAIN_TIMEZONE, or 'UTC' when unset or invalid. */
  timeZone: string;
  /** True when the caller supplied the reference date. */
  explicit: boolean;
}

export class ReferenceDateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReferenceDateError";
  }
}

/** Effective-date sources (mig080) that describe the content, not the row. */
const CONTENT_DATE_SOURCES: ReadonlySet<string> = new Set(["date", "event_date", "published", "filename"]);

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** MEMRAIN_TIMEZONE when it names a real IANA zone, else UTC. */
export function thinkTimeZone(raw: string | undefined = process.env.MEMRAIN_TIMEZONE): string {
  return validTimeZone(raw) ?? "UTC";
}

/** The calendar day an instant falls on in `timeZone`, as YYYY-MM-DD. */
export function dayInZone(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(instant);
}

/**
 * Validate a caller-supplied reference date: a real YYYY-MM-DD calendar day no
 * later than tomorrow in `timeZone` (one day of slack covers a caller whose
 * clock runs ahead of the brain's zone).
 */
export function parseReferenceDate(raw: string, timeZone: string, now: Date = new Date()): string {
  const value = raw.trim();
  const m = ISO_DAY.exec(value);
  if (!m) throw new ReferenceDateError(`reference_date must be YYYY-MM-DD (got "${value.slice(0, 40)}").`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) {
    throw new ReferenceDateError(`reference_date is not a real calendar date: "${value}".`);
  }
  const tomorrow = dayInZone(new Date(now.getTime() + 86_400_000), timeZone);
  if (value > tomorrow) {
    throw new ReferenceDateError(
      `reference_date ${value} is in the future (today is ${dayInZone(now, timeZone)} in ${timeZone}).`,
    );
  }
  return value;
}

export function resolveThinkTemporalContext(
  opts: { referenceDate?: string; now?: Date; timeZone?: string } = {},
): ThinkTemporalContext {
  const timeZone = opts.timeZone ?? thinkTimeZone();
  const now = opts.now ?? new Date();
  if (opts.referenceDate !== undefined) {
    return { referenceDate: parseReferenceDate(opts.referenceDate, timeZone, now), timeZone, explicit: true };
  }
  return { referenceDate: dayInZone(now, timeZone), timeZone, explicit: false };
}

/**
 * The content date of a document as YYYY-MM-DD, or null. A value stored at
 * exactly midnight UTC is a day-only frontmatter date and renders as written;
 * any other instant renders in `timeZone`.
 */
export function pageContentDate(
  effectiveDate: string | Date | null | undefined,
  source: string | null | undefined,
  timeZone: string,
): string | null {
  if (!source || !CONTENT_DATE_SOURCES.has(source)) return null;
  if (effectiveDate === null || effectiveDate === undefined || effectiveDate === "") return null;
  if (typeof effectiveDate === "string" && ISO_DAY.test(effectiveDate.trim())) return effectiveDate.trim();
  const instant = effectiveDate instanceof Date ? effectiveDate : new Date(effectiveDate);
  if (!Number.isFinite(instant.getTime())) return null;
  if (
    instant.getUTCHours() === 0 &&
    instant.getUTCMinutes() === 0 &&
    instant.getUTCSeconds() === 0 &&
    instant.getUTCMilliseconds() === 0
  ) {
    return instant.toISOString().slice(0, 10);
  }
  return dayInZone(instant, timeZone);
}

/** Words whose meaning moves with the day or the hour, in English, German and Russian (written as \\u escapes, as in search/time-range.ts). */
const RELATIVE_TIME = [
  /(?<![\p{L}\p{N}])(?:today|tonight|tomorrow|yesterday|now|nowadays|current(?:ly)?|recent(?:ly)?|lately|soon|upcoming|overdue|ago|so far|at the moment|these days|how (?:long|old)|(?:minutes?|hours?|days?|weeks?|months?|years?) (?:left|until|since)|(?:week|month|quarter|year) to date|[mqy]td|(?:this|last|past|next|previous|coming|trailing|rolling) (?:(?:[\p{L}\d]+[ -]){0,2}(?:minute|hour|day|night|morning|afternoon|evening|week|weekend|month|quarter|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?|\d+ ?(?:min|hrs?|[hdwm]))|(?:in|within) (?:\d+|an?|one|two|three|four|five|six|seven|ten|a few|several) (?:minute|hour|day|week|month|year)s?|(?:on|by|until|till|since|before|after) (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])(?:heute|morgen|gestern|jetzt|derzeit|zurzeit|momentan|aktuell\p{L}*|k\u00FCrzlich|neulich|bald|bisher|\u00FCberf\u00E4llig\p{L}*|(?:vor|in|seit|binnen|innerhalb von) (?:\d+|ein(?:e[mnr]?)?|zwei|drei|vier|f\u00FCnf|sechs|sieben|zehn|wenigen|einigen) (?:minute|stunde|tag|woche|wochenende|monat|quartal|jahr)\p{L}*|(?:diese|letzte|vorige|vergangene|n\u00E4chste|kommende)[nrsm]? (?:[\p{L}\d]+ ){0,2}(?:(?:minute|stunde|tag|woche|wochenende|monat|quartal|jahr)\p{L}*|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag)|(?:am|bis|bis zum|seit|ab|vor|nach) (?:montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag))(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])(?:\u0441\u0435\u0433\u043E\u0434\u043D\u044F|\u0437\u0430\u0432\u0442\u0440\u0430|\u0432\u0447\u0435\u0440\u0430|\u0441\u0435\u0439\u0447\u0430\u0441|\u043D\u0435\u0434\u0430\u0432\u043D\u043E|\u0441\u043A\u043E\u0440\u043E|\u043D\u0430\u0437\u0430\u0434|\u0442\u0435\u043A\u0443\u0449\p{L}*|\u043F\u0440\u043E\u0441\u0440\u043E\u0447\p{L}*|(?:\u044D\u0442(?:\u043E\u0442|[\u0430\u0443\u0438]|\u043E\u0439|\u043E\u043C|\u0438\u0445)|\u043F\u0440\u043E\u0448\u043B\p{L}*|\u0441\u043B\u0435\u0434\u0443\u044E\u0449\p{L}*|\u0431\u043B\u0438\u0436\u0430\u0439\u0448\p{L}*|\u043F\u043E\u0441\u043B\u0435\u0434\u043D\p{L}*) (?:[\p{L}\d]+ ){0,2}(?:\u043C\u0438\u043D\u0443\u0442\p{L}*|\u0447\u0430\u0441\p{L}{0,3}|\u0434\u0435\u043D\u044C|\u0434\u043D\p{L}*|\u043D\u0435\u0434\u0435\u043B\p{L}*|\u043C\u0435\u0441\u044F\u0446\p{L}*|\u043A\u0432\u0430\u0440\u0442\u0430\u043B\p{L}*|\u0433\u043E\u0434\p{L}*|\u043B\u0435\u0442|\u043F\u043E\u043D\u0435\u0434\u0435\u043B\u044C\u043D\u0438\u043A\p{L}*|\u0432\u0442\u043E\u0440\u043D\u0438\u043A\p{L}*|\u0441\u0440\u0435\u0434[\u0430\u0435\u0443\u044B]|\u0447\u0435\u0442\u0432\u0435\u0440\u0433\p{L}*|\u043F\u044F\u0442\u043D\u0438\u0446\p{L}*|\u0441\u0443\u0431\u0431\u043E\u0442\p{L}*|\u0432\u043E\u0441\u043A\u0440\u0435\u0441\u0435\u043D\u044C\p{L}*)|\u0447\u0435\u0440\u0435\u0437 (?:[\p{L}\d]+ ){0,2}(?:\u043C\u0438\u043D\u0443\u0442\p{L}*|\u0447\u0430\u0441\p{L}{0,3}|\u0434\u0435\u043D\u044C|\u0434\u043D\p{L}*|\u043D\u0435\u0434\u0435\u043B\p{L}*|\u043C\u0435\u0441\u044F\u0446\p{L}*|\u043A\u0432\u0430\u0440\u0442\u0430\u043B\p{L}*|\u0433\u043E\u0434\p{L}*|\u043B\u0435\u0442)|(?:\u043A|\u0434\u043E|\u0432\u043E?|\u0441\u043E?|\u043F\u043E\u0441\u043B\u0435) (?:\u043F\u043E\u043D\u0435\u0434\u0435\u043B\u044C\u043D\u0438\u043A\p{L}*|\u0432\u0442\u043E\u0440\u043D\u0438\u043A\p{L}*|\u0441\u0440\u0435\u0434[\u0430\u0435\u0443\u044B]|\u0447\u0435\u0442\u0432\u0435\u0440\u0433\p{L}*|\u043F\u044F\u0442\u043D\u0438\u0446\p{L}*|\u0441\u0443\u0431\u0431\u043E\u0442\p{L}*|\u0432\u043E\u0441\u043A\u0440\u0435\u0441\u0435\u043D\u044C\p{L}*))(?![\p{L}\p{N}])/iu,
];

/** Whether the answer depends on the day it is asked: "what is due this week", "how old is". */
export const asksAboutNow = (question: string): boolean => RELATIVE_TIME.some((re) => re.test(question.replace(/\s+/g, " ")));

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** A full date, a month as `2026-05`, or a month as `May 2026`. */
const QUESTION_DATE_RE = new RegExp(
  String.raw`\b(\d{4})-(\d{2})(?:-(\d{2}))?(?![\w-])|\b(${MONTHS.map((m) => (m.length > 3 ? `${m}|${m.slice(0, 3)}` : m)).join("|")}),?\s+(\d{4})\b`,
  "gi",
);

/** The one day a question names, or the one month it asks about ("in May 2026"), unless it is a range bound. */
export function questionDateWindow(question: string): { since: string; until: string } | undefined {
  const dates = [...question.matchAll(QUESTION_DATE_RE)];
  if (dates.length !== 1) return undefined;
  const match = dates[0]!;
  const before = question.slice(0, match.index);
  if (/\b(?:since|after|before|until|from|by|between)\b[^.!?\n]*$/i.test(before)) return undefined;
  // A month narrows only after "in" or "during": "plans for May 2026" may be older, "April and May 2026" is a range.
  if (match[3] === undefined && !/\b(?:in|during)\s+$/i.test(before)) return undefined;
  const year = Number(match[1] ?? match[5]);
  const month = match[4] !== undefined ? MONTHS.findIndex((m) => m.startsWith(match[4]!.toLowerCase().slice(0, 3))) : Number(match[2]) - 1;
  if (year < 1900 || month < 0 || month > 11) return undefined;
  const iso = (day: number) => new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);
  if (match[3] === undefined) return { since: iso(1), until: new Date(Date.UTC(year, month + 1, 0)).toISOString().slice(0, 10) };
  const day = iso(Number(match[3]));
  return day === match[0] ? { since: day, until: day } : undefined;
}
