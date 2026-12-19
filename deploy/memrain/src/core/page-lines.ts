/**
 * `page_get` line reads: `lines: "N-M"` returns those lines of the body, and
 * `grep: "<text>"` the lines holding the text (a case-insensitive substring,
 * never a regex; `a|b` matches either side) with `context` lines either side.
 * Every returned line carries its 1-based number, so a later `lines` read or a
 * `page_edit` can aim at it.
 */
import { OperationError } from "./operation-error.ts";

export interface NumberedLine {
  n: number;
  text: string;
}

export interface PageLinesResult {
  body_lines: NumberedLine[];
  total_lines: number;
  /** grep only: matching lines in the whole body, including any past the cap. */
  total_matches?: number;
  truncated?: boolean;
}

/** Lines one read returns at most. */
export const MAX_RETURNED_LINES = 400;
/** Characters of body text one read returns at most. */
export const MAX_RETURNED_CHARS = 100_000;
export const MAX_GREP_CONTEXT = 5;
const MAX_GREP_CHARS = 500;

function bad(message: string, fix: string): OperationError {
  return new OperationError("invalid_params", `page_get: ${message}`, fix);
}

/** `"12"`, `"12-40"` or `"12-"` → an inclusive 1-based range. */
export function parseLineRange(spec: string): { from: number; to: number } {
  const m = /^(\d+)(?:-(\d*))?$/.exec(spec.replace(/\s/g, ""));
  if (!m) throw bad("`lines` must look like 12, 12-40 or 12-", 'Pass lines as "N-M" (1-based, inclusive).');
  const from = Number(m[1]);
  const to = m[2] === undefined ? from : m[2] === "" ? Number.MAX_SAFE_INTEGER : Number(m[2]);
  if (from < 1 || to < from) throw bad("`lines` must start at 1 or later and end at or after its start", 'Pass lines as "N-M" with 1 <= N <= M.');
  return { from, to };
}

/** The alternatives of a grep term: `a|b` → ["a", "b"], lowercased, empties dropped. */
export function grepAlternatives(term: string): string[] {
  return [...new Set(term.split("|").map((t) => t.trim().toLowerCase()).filter(Boolean))];
}

function capped(lines: NumberedLine[]): { lines: NumberedLine[]; truncated: boolean } {
  const out: NumberedLine[] = [];
  let chars = 0;
  for (const l of lines) {
    if (out.length >= MAX_RETURNED_LINES || chars + l.text.length > MAX_RETURNED_CHARS) return { lines: out, truncated: true };
    out.push(l);
    chars += l.text.length;
  }
  return { lines: out, truncated: false };
}

export function readPageLines(body: string, req: { lines?: string; grep?: string; context?: number }): PageLinesResult {
  const all = body.split("\n");
  if (req.lines !== undefined && req.grep !== undefined) throw bad("pass `lines` or `grep`, not both", "Drop one of them.");
  if (req.lines !== undefined) {
    const { from, to } = parseLineRange(req.lines);
    const picked = all.slice(from - 1, Math.min(to, all.length)).map((text, i) => ({ n: from + i, text }));
    const c = capped(picked);
    return { body_lines: c.lines, total_lines: all.length, ...(c.truncated ? { truncated: true } : {}) };
  }
  const term = req.grep ?? "";
  if (term.length > MAX_GREP_CHARS) throw bad(`\`grep\` is longer than ${MAX_GREP_CHARS} characters`, "Shorten the text to find.");
  const alts = grepAlternatives(term);
  if (alts.length === 0) throw bad("`grep` is empty", "Pass the text to find.");
  const context = Math.min(MAX_GREP_CONTEXT, Math.max(0, Math.floor(req.context ?? 0)));
  const hits: number[] = [];
  all.forEach((line, i) => {
    const low = line.toLowerCase();
    if (alts.some((a) => low.includes(a))) hits.push(i);
  });
  const keep = new Set<number>();
  for (const i of hits) for (let j = Math.max(0, i - context); j <= Math.min(all.length - 1, i + context); j++) keep.add(j);
  const picked = [...keep].sort((a, b) => a - b).map((i) => ({ n: i + 1, text: all[i]! }));
  const c = capped(picked);
  return { body_lines: c.lines, total_lines: all.length, total_matches: hits.length, ...(c.truncated ? { truncated: true } : {}) };
}
