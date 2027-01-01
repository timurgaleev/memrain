/**
 * Where a retired fact's validity ends when a replacement supersedes it: at the
 * replacement's start when that falls inside the retired window (after its
 * start, before its stored end or today); otherwise at its stored end or today,
 * whichever is earlier, so a backdated, undated or future-dated replacement
 * never leaves the retired fact open. An open fact never ends before its own
 * start, and a stored end is never moved later.
 */
export function supersededValidUntilSql(newDateParam: number): string {
  if (!Number.isSafeInteger(newDateParam) || newDateParam < 1) throw new Error("invalid date parameter");
  const date = `$${newDateParam}::date`;
  return `CASE WHEN ${date} > COALESCE(valid_from, '-infinity'::date)
                AND ${date} < COALESCE(valid_until, CURRENT_DATE)
               THEN ${date}
               WHEN valid_until IS NULL THEN GREATEST(CURRENT_DATE, valid_from)
               ELSE LEAST(valid_until, GREATEST(CURRENT_DATE, valid_from)) END`;
}

/** The rows that hold on `day` (an SQL date): begun, and not over yet. One rule for the value shown and for values that disagree. */
export function holdsOnSql(day: string, alias = ""): string {
  const at = alias === "" ? "" : `${alias}.`;
  return `COALESCE(${at}valid_from, '-infinity'::date) <= ${day} AND COALESCE(${at}valid_until, 'infinity'::date) > ${day}`;
}

/** Where a trait's value ends when another follows it: on the day that one begins, also one still to come, and never before its own start. */
export function followedFromSql(newDateParam: number): string {
  return `COALESCE(GREATEST($${newDateParam}::date, valid_from), CURRENT_DATE)`;
}
