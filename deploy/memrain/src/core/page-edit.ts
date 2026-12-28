/**
 * page_edit: ordered exact-string replacements on a page's markdown body.
 *
 * The body is split into editable text and protected spans: the facts and
 * takes fences (either marker brand). Those fences are reconciled into their
 * own tables on every write, so an edit that touched one would change a ledger
 * row through a back door; they are written with add_fact / forget_fact and
 * the takes tools instead. Every edit must match exactly once inside editable
 * text, and the edits apply in order, each to the text the previous one left,
 * all or nothing. Bytes outside the edited spans are kept as they were.
 *
 * An edit may name a section by its heading instead of quoting old_text: the
 * section's body (everything under the heading up to the next heading of the
 * same or a higher level) is replaced, in every section with that heading,
 * provided their number is `expect_matches` (default 1).
 */
import { OperationError, type PublicErrorEnvelope } from "./operation-error.ts";
import { keyMarkers } from "./secret-marker-key.ts";
import { FENCE_BRANDS, fenceMarkers, type FenceKind } from "./fence-shared.ts";
import { findSections } from "./page-window.ts";

export const PAGE_EDIT_MAX_EDITS = 50;
export const PAGE_EDIT_DIFF_MAX_BYTES = 8 * 1024;
export const PAGE_EDIT_MAX_EXPECT_MATCHES = 50;

/** A text replacement, or a section body replacement by heading. */
export type PageEdit =
  | { old_text: string; new_text: string }
  | { heading: string; new_text: string; expect_matches: number };

/** A refused edit. The index and match count are counters, safe on every ingress. */
export class PageEditError extends OperationError {
  constructor(
    code: "edit_invalid" | "edit_no_match" | "edit_ambiguous_match" | "edit_protected_span",
    message: string,
    suggestion: string,
    public readonly editIndex?: number,
    public readonly matchCount?: number,
  ) {
    super(code, message, suggestion);
    this.name = "PageEditError";
  }

  override toEnvelope(isPublic: boolean): PublicErrorEnvelope & { edit_index?: number; match_count?: number } {
    return {
      ...super.toEnvelope(isPublic),
      ...(this.editIndex !== undefined ? { edit_index: this.editIndex } : {}),
      ...(this.matchCount !== undefined ? { match_count: this.matchCount } : {}),
    };
  }
}

const FENCE_KINDS: readonly FenceKind[] = ["facts", "takes"];
const FENCES = FENCE_KINDS.flatMap((kind) => FENCE_BRANDS.map((brand) => fenceMarkers(kind, brand)));
const MARKERS = FENCES.flatMap((f) => [f.begin, f.end]);
const END_OF = new Map(FENCES.map((f) => [f.begin, f.end]));
const MARKER_PATTERN = new RegExp(MARKERS.map((m) => m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");

/**
 * Validates the wire shape: 1–50 objects, each `{old_text, new_text}` with
 * old_text non-empty, or `{heading, new_text, expect_matches?}`.
 */
export function parsePageEdits(value: unknown): PageEdit[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > PAGE_EDIT_MAX_EDITS) {
    throw new PageEditError(
      "edit_invalid",
      `page_edit: \`edits\` must be an array of 1 to ${PAGE_EDIT_MAX_EDITS} replacements`,
      'Pass edits: [{"old_text": "…", "new_text": "…"}] in the order to apply them.',
    );
  }
  return value.map((edit, index): PageEdit => {
    const record = edit as Record<string, unknown> | null;
    const section = record !== null && typeof record === "object" && "heading" in record;
    const keys = section ? ["heading", "new_text", "expect_matches"] : ["old_text", "new_text"];
    if (
      record === null ||
      typeof record !== "object" ||
      Array.isArray(record) ||
      Object.keys(record).some((k) => !keys.includes(k)) ||
      typeof record[section ? "heading" : "old_text"] !== "string" ||
      typeof record["new_text"] !== "string"
    ) {
      throw new PageEditError(
        "edit_invalid",
        `page_edit: edit ${index} must be an object with string old_text (or heading) and new_text`,
        'Each edit is {"old_text": "…", "new_text": "…"} or {"heading": "…", "new_text": "…", "expect_matches": 1}.',
        index,
      );
    }
    const newText = record["new_text"] as string;
    if (MARKERS.some((marker) => newText.includes(marker))) {
      throw new PageEditError(
        "edit_protected_span",
        `page_edit: edit ${index} would write a facts or takes fence marker`,
        "Write facts with add_fact / forget_fact and takes with the takes tools.",
        index,
      );
    }
    if (section) {
      const heading = record["heading"] as string;
      const expect = record["expect_matches"] ?? 1;
      if (heading.trim().length === 0 || /[\r\n]/.test(heading)) {
        throw new PageEditError("edit_invalid", `page_edit: edit ${index} needs a one-line, non-empty heading`,
          "Pass the heading text as page_get shows it, without the body.", index);
      }
      if (typeof expect !== "number" || !Number.isInteger(expect) || expect < 1 || expect > PAGE_EDIT_MAX_EXPECT_MATCHES) {
        throw new PageEditError("edit_invalid", `page_edit: edit ${index}'s expect_matches must be an integer from 1 to ${PAGE_EDIT_MAX_EXPECT_MATCHES}`,
          "Omit expect_matches for a heading that occurs once.", index);
      }
      return { heading, new_text: newText, expect_matches: expect };
    }
    const oldText = record["old_text"] as string;
    if (oldText.length === 0) {
      throw new PageEditError(
        "edit_invalid",
        `page_edit: edit ${index} has an empty old_text`,
        "Quote enough existing text to match exactly once; use page_put to write a whole page.",
        index,
      );
    }
    return { old_text: oldText, new_text: newText };
  });
}

interface Segment {
  text: string;
  editable: boolean;
}

function malformedFence(): PageEditError {
  return new PageEditError(
    "edit_invalid",
    "page_edit: a facts or takes fence on this page is malformed",
    "Read the page and repair the fence with page_put before editing it.",
  );
}

function bodySegments(body: string): Segment[] {
  const segments: Segment[] = [];
  let cursor = 0;
  let open: { start: number; end: string } | undefined;
  for (const token of body.matchAll(MARKER_PATTERN)) {
    const marker = token[0];
    const at = token.index;
    if (open === undefined) {
      const end = END_OF.get(marker);
      // A stray end marker outside any fence is still a marker: never editable.
      if (end === undefined) throw malformedFence();
      if (at > cursor) segments.push({ text: body.slice(cursor, at), editable: true });
      open = { start: at, end };
      continue;
    }
    if (marker !== open.end) throw malformedFence();
    cursor = at + marker.length;
    segments.push({ text: body.slice(open.start, cursor), editable: false });
    open = undefined;
  }
  if (open !== undefined) throw malformedFence();
  if (cursor < body.length) segments.push({ text: body.slice(cursor), editable: true });
  return segments;
}

function occurrences(haystack: string, needle: string): number[] {
  const found: number[] = [];
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) found.push(at);
  return found;
}

/**
 * Apply the edits in order, all or nothing. Returns the new body. A redaction
 * marker matches in its old and its keyed form, whichever the caller was shown.
 */
export function applyPageEdits(body: string, edits: readonly PageEdit[]): string {
  let segments = bodySegments(keyMarkers(body));
  edits.forEach((given, index) => {
    const edit: PageEdit = "heading" in given ? given : { ...given, old_text: keyMarkers(given.old_text) };
    const whole = segments.map((s) => s.text).join("");
    if ("heading" in edit) {
      const replaced = replaceSections(whole, edit, index);
      if (!sameFences(whole, replaced)) {
        throw new PageEditError(
          "edit_protected_span",
          `page_edit: edit ${index}'s section holds a facts or takes fence`,
          "Edit the text around the fence with old_text; write facts with add_fact / forget_fact and takes with the takes tools.",
          index,
        );
      }
      segments = bodySegments(replaced);
      return;
    }
    const ranges: Array<{ start: number; end: number; i: number }> = [];
    let offset = 0;
    segments.forEach((s, i) => {
      ranges.push({ start: offset, end: offset + s.text.length, i });
      offset += s.text.length;
    });
    const inside = (at: number) =>
      ranges.find((r) => segments[r.i]!.editable && at >= r.start && at + edit.old_text.length <= r.end);
    const all = occurrences(whole, edit.old_text);
    const allowed = all.filter((at) => inside(at) !== undefined);
    if (allowed.length === 0 && all.length > 0) {
      throw new PageEditError(
        "edit_protected_span",
        `page_edit: edit ${index}'s old_text touches a facts or takes fence`,
        "Quote only ordinary page text; write facts with add_fact / forget_fact and takes with the takes tools.",
        index,
      );
    }
    if (allowed.length === 0) {
      throw new PageEditError(
        "edit_no_match",
        `page_edit: edit ${index}'s old_text was not found in the page`,
        "Read the page with page_get and copy old_text exactly, whitespace included; earlier edits in the same call are already applied to the text it matches.",
        index,
        0,
      );
    }
    if (allowed.length > 1) {
      throw new PageEditError(
        "edit_ambiguous_match",
        `page_edit: edit ${index}'s old_text matches ${allowed.length} places`,
        "Include surrounding text in old_text so it matches exactly once.",
        index,
        allowed.length,
      );
    }
    const at = allowed[0]!;
    const range = inside(at)!;
    const seg = segments[range.i]!;
    const local = at - range.start;
    const replaced = seg.text.slice(0, local) + edit.new_text + seg.text.slice(local + edit.old_text.length);
    segments = segments.map((s, i) => (i === range.i ? { text: replaced, editable: true } : s));
  });
  const result = segments.map((s) => s.text).join("");
  // Edits can assemble a marker no single new_text carries (two edits, or one
  // next to partial marker text): the result must hold exactly the fences the
  // page had, byte for byte.
  if (!sameFences(body, result)) {
    throw new PageEditError(
      "edit_protected_span",
      "page_edit: the edits together would create or change a facts or takes fence",
      "Write facts with add_fact / forget_fact and takes with the takes tools.",
    );
  }
  return result;
}

/**
 * Replace the body of every section headed `edit.heading`, refusing unless
 * there are exactly `expect_matches` of them and none lies inside another.
 * The new body sits between a blank line after the heading and a blank line
 * before the next heading.
 */
function replaceSections(whole: string, edit: { heading: string; new_text: string; expect_matches: number }, index: number): string {
  const sections = findSections(whole, edit.heading);
  if (sections.length === 0) {
    throw new PageEditError(
      "edit_no_match",
      `page_edit: edit ${index}'s heading was not found in the page`,
      "Read the page with page_get (its headings list) and pass the heading text exactly; earlier edits in the same call are already applied.",
      index,
      0,
    );
  }
  if (sections.length !== edit.expect_matches) {
    throw new PageEditError(
      "edit_ambiguous_match",
      `page_edit: edit ${index}'s heading matches ${sections.length} sections, expected ${edit.expect_matches}`,
      `Pass expect_matches: ${sections.length} to replace every one of them, or edit with old_text to change one.`,
      index,
      sections.length,
    );
  }
  if (sections.some((s, i) => i > 0 && s.start < sections[i - 1]!.end)) {
    throw new PageEditError(
      "edit_ambiguous_match",
      `page_edit: edit ${index}'s heading names a section nested inside another with the same heading`,
      "Edit with old_text instead.",
      index,
      sections.length,
    );
  }
  let text = edit.new_text.replace(/^(?:\r?\n)+/, "");
  while (text.endsWith("\n")) text = text.slice(0, text.endsWith("\r\n") ? -2 : -1);
  let out = whole;
  for (const s of [...sections].reverse()) {
    const headingEnd = whole[s.bodyStart - 1] === "\n" ? "" : "\n";
    const next = s.end < whole.length ? "\n" : "";
    out = out.slice(0, s.bodyStart) + headingEnd + (text ? `\n${text}\n` : "") + next + out.slice(s.end);
  }
  return out;
}

/** True when `after` holds exactly the facts and takes fences `before` has, byte for byte. */
function sameFences(before: string, after: string): boolean {
  const protectedText = (segs: Segment[]) => segs.filter((s) => !s.editable).map((s) => s.text);
  let kept: string[];
  try {
    kept = protectedText(bodySegments(after));
  } catch {
    return false; // a stray or unbalanced marker
  }
  const had = protectedText(bodySegments(before));
  return kept.length === had.length && kept.every((t, i) => t === had[i]);
}

/**
 * The secret scan runs over the whole edited body, so it can rewrite text
 * inside a fence, and the reconcile after the write would take the rewritten
 * fence as the ledger's new truth. Refuse instead of changing a fence.
 */
export function assertScanKeptFences(edited: string, scanned: string): void {
  // The scan also turns a marker of the old form into the keyed one: that is no credential in the fence.
  if (scanned === edited || sameFences(keyMarkers(edited), scanned)) return;
  throw new PageEditError(
    "edit_protected_span",
    "page_edit: the page holds a credential inside a facts or takes fence, which an edit cannot rewrite",
    "Run `memrain secrets audit` to clear the stored credential, then retry the edit.",
  );
}

/** page_edit's response, less the search and derived-write fields. */
export function pageEditResponse(
  r: { slug: string; version_n: number; changed: boolean },
  editsApplied: number,
  edited: { before: string; after: string } | undefined,
  secretsFound: number | undefined,
): Record<string, unknown> {
  const before = edited?.before ?? "";
  const after = edited?.after ?? before;
  return {
    ok: true,
    slug: r.slug,
    version: r.version_n,
    changed: r.changed,
    edits_applied: editsApplied,
    ...boundedDiff(before, after, `${r.slug}.md`),
    ...(secretsFound !== undefined ? { secrets_found: secretsFound } : {}),
  };
}

// ---------------------------------------------------------------------------
// Unified diff of the edit, for the response. Line LCS over the region between
// the common prefix and suffix; a region too large for the table falls back to
// one replace hunk, which is still a correct diff, only a coarser one.
// ---------------------------------------------------------------------------

const DIFF_CONTEXT = 3;
const MAX_LCS_CELLS = 4_000_000;

type Op = { kind: " " | "-" | "+"; line: string };

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function middleOps(a: string[], b: string[]): Op[] {
  if (a.length * b.length > MAX_LCS_CELLS) {
    return [...a.map((line) => ({ kind: "-" as const, line })), ...b.map((line) => ({ kind: "+" as const, line }))];
  }
  const w = b.length + 1;
  const table = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * w + j] = a[i] === b[j] ? table[(i + 1) * w + j + 1]! + 1 : Math.max(table[(i + 1) * w + j]!, table[i * w + j + 1]!);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ kind: " ", line: a[i]! });
      i++;
      j++;
    } else if (table[(i + 1) * w + j]! >= table[i * w + j + 1]!) {
      ops.push({ kind: "-", line: a[i++]! });
    } else {
      ops.push({ kind: "+", line: b[j++]! });
    }
  }
  while (i < a.length) ops.push({ kind: "-", line: a[i++]! });
  while (j < b.length) ops.push({ kind: "+", line: b[j++]! });
  return ops;
}

export function unifiedDiff(before: string, after: string, label: string): string {
  if (before === after) return "";
  const a = splitLines(before);
  const b = splitLines(after);
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const ops: Op[] = [
    ...a.slice(0, pre).map((line) => ({ kind: " " as const, line })),
    ...middleOps(a.slice(pre, a.length - suf), b.slice(pre, b.length - suf)),
    ...a.slice(a.length - suf).map((line) => ({ kind: " " as const, line })),
  ];
  const changes = ops.flatMap((op, k) => (op.kind === " " ? [] : [k]));
  const out = [`--- a/${label}`, `+++ b/${label}`];
  if (changes.length === 0) {
    // Only the trailing newline moved; the line view cannot show it.
    out.push("@@ -0,0 +0,0 @@", "\\ trailing newline changed");
    return `${out.join("\n")}\n`;
  }
  const hunks: Array<[number, number]> = [];
  for (const k of changes) {
    const last = hunks[hunks.length - 1];
    if (last !== undefined && k - last[1] <= DIFF_CONTEXT * 2 + 1) last[1] = k;
    else hunks.push([k, k]);
  }
  // Line numbers before each op, in the old and the new text.
  const aAt: number[] = [];
  const bAt: number[] = [];
  let ai = 0;
  let bi = 0;
  for (const op of ops) {
    aAt.push(ai);
    bAt.push(bi);
    if (op.kind !== "+") ai++;
    if (op.kind !== "-") bi++;
  }
  for (const [first, last] of hunks) {
    const start = Math.max(0, first - DIFF_CONTEXT);
    const end = Math.min(ops.length - 1, last + DIFF_CONTEXT);
    const slice = ops.slice(start, end + 1);
    const aCount = slice.filter((op) => op.kind !== "+").length;
    const bCount = slice.filter((op) => op.kind !== "-").length;
    const aStart = aCount === 0 ? aAt[start]! : aAt[start]! + 1;
    const bStart = bCount === 0 ? bAt[start]! : bAt[start]! + 1;
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`);
    for (const op of slice) out.push(`${op.kind}${op.line}`);
  }
  return `${out.join("\n")}\n`;
}

/** The diff cut on a line boundary so it stays within PAGE_EDIT_DIFF_MAX_BYTES. */
export function boundedDiff(before: string, after: string, label: string): { diff: string; diff_truncated?: true } {
  const full = unifiedDiff(before, after, label);
  if (Buffer.byteLength(full) <= PAGE_EDIT_DIFF_MAX_BYTES) return { diff: full };
  let kept = "";
  let bytes = 0;
  for (const line of full.split("\n")) {
    const size = Buffer.byteLength(line) + 1;
    if (bytes + size > PAGE_EDIT_DIFF_MAX_BYTES) break;
    kept += `${line}\n`;
    bytes += size;
  }
  return { diff: kept, diff_truncated: true };
}
