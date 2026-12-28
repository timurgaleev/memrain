/**
 * The brain's time zone: one reader of MEMRAIN_TIMEZONE for every place that
 * needs local time. It is read from the environment on each call, so a change
 * saved in the admin applies without a restart.
 *
 * Unset (or a name that is no IANA zone) is null, and each caller keeps its own
 * fallback: UTC for "today" in answers, page dates and the chronicle,
 * Europe/Berlin for quiet hours and the digest.
 */

/** An IANA zone in its canonical spelling, or null when it is not one. */
export function validTimeZone(raw: string | null | undefined): string | null {
  const tz = raw?.trim() ?? "";
  if (tz === "" || tz.length > 64) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** MEMRAIN_TIMEZONE, or null when it is unset or no zone. */
export function brainZone(env: NodeJS.ProcessEnv = process.env): string | null {
  return validTimeZone(env.MEMRAIN_TIMEZONE);
}
