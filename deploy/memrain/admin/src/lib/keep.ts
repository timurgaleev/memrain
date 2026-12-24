import { fmtInt } from "./format.ts";

/** The saved number of days; 0 when nothing is deleted. */
export function keepDays(value: string): number {
  const n = Number(value.trim());
  return Number.isInteger(n) && n > 0 ? n : 0;
}

export function keepLabel(days: number, forever: string): string {
  if (days === 0) return forever;
  return days >= 365 && days % 365 === 0 ? `${days / 365} year${days === 365 ? "" : "s"}` : `${fmtInt(days)} days`;
}
