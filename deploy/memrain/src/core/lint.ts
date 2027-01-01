/**
 * Lint core — frontmatter conformance over the indexed corpus.
 *
 * Rules (stable, in-code rather than config):
 *   1. frontmatter.title is a non-empty string
 *   2. frontmatter.tags is an array or string
 *   3. frontmatter.created exists
 *   4. frontmatter.updated exists
 *
 * Scope: file-backed notes only. Virtual-scheme rows (`page://`,
 * `page-truth://`, channel items) and code docs (`kind: code`) carry
 * frontmatter the writer controls and can never satisfy these rules, so
 * counting them would only bury the notes that can be fixed.
 *
 * Read-only: it reports violations and nothing repairs them automatically —
 * `memrain lint --fix` only strips LLM preambles and page-wide fences, and ingest
 * inference only fills a file with no frontmatter at all. The fields have to be
 * added to the source file's frontmatter; the next re-read indexes them. Shared
 * by the `memrain lint` CLI and the `lint` cycle phase so both apply the
 * identical ruleset.
 */
import type { Engine } from "./engine/interface.ts";

export interface LintIssue {
  documentId: string;
  sourcePath: string;
  rules: string[];
}

export interface LintReport {
  ok: boolean;
  totalScanned: number;
  issues: LintIssue[];
  summary: Record<string, number>;
}

interface DocRow {
  id: string;
  source_path: string;
  frontmatter: Record<string, unknown> | null;
}

/** Lint a single frontmatter object → list of broken-rule keys. */
export function lintFrontmatter(fm: Record<string, unknown> | null): string[] {
  const f = fm ?? {};
  const broken: string[] = [];
  if (typeof f["title"] !== "string" || f["title"].length === 0) {
    broken.push("title-missing");
  }
  if (!Array.isArray(f["tags"]) && typeof f["tags"] !== "string") {
    broken.push("tags-missing");
  }
  if (!f["created"]) broken.push("created-missing");
  if (!f["updated"]) broken.push("updated-missing");
  return broken;
}

/** Scan every document's frontmatter and return a conformance report. */
export async function lintCorpus(engine: Engine): Promise<LintReport> {
  // Project ONLY the four fields `lintFrontmatter` reads, never the whole
  // `frontmatter` column: voicenote/gcal docs carry 18–30 MB frontmatter, and
  // materializing the full column for the entire corpus into one array is the
  // frontmatter-inference OOM (the `lint` phase runs first + default-ON every
  // cycle tick → ~3.4 GB RSS → cgroup OOM-kill). Mirrors the same fix already
  // applied in extract.ts. `jsonb_build_object` runs on Postgres and PGLite.
  const r = await engine.query<DocRow>(
    `SELECT id, source_path,
            jsonb_build_object(
              'title',   frontmatter->'title',
              'tags',    frontmatter->'tags',
              'created', frontmatter->'created',
              'updated', frontmatter->'updated'
            ) AS frontmatter
       FROM documents
      WHERE source_path !~* '^[a-z][a-z0-9+.-]+:'
        AND COALESCE(frontmatter->>'kind', '') <> 'code'`,
  );
  const issues: LintIssue[] = [];
  for (const d of r.rows) {
    const broken = lintFrontmatter(d.frontmatter);
    if (broken.length > 0) {
      issues.push({ documentId: d.id, sourcePath: d.source_path, rules: broken });
    }
  }
  return {
    ok: issues.length === 0,
    totalScanned: r.rows.length,
    issues,
    summary: summariseLint(issues),
  };
}

export function summariseLint(issues: LintIssue[]): Record<string, number> {
  const tally: Record<string, number> = {};
  for (const i of issues) {
    for (const rule of i.rules) tally[rule] = (tally[rule] ?? 0) + 1;
  }
  return tally;
}

// ── File-content lint ───────────────────────────────────────────────────────
//
// Deterministic page-quality rules over RAW markdown text — LLM artifacts,
// placeholder dates, missing frontmatter, broken citations, empty sections —
// plus an auto-repair for the fixable subset. Zero LLM calls. Used by
// `memrain lint <dir|file> [--fix]`; the DB-corpus `lintCorpus` above stays the
// cycle phase's ruleset.

export interface ContentLintIssue {
  file: string;
  line: number;
  rule: string;
  message: string;
  fixable: boolean;
}

/**
 * A line an assistant puts above the page it was asked for: "Of course! Here is
 * a detailed page about databases." Only a whole line that announces the page
 * counts, at the top of the page and with the page below it. "Sure! Here are the
 * door codes: front 4512." is the note's own text, and so is such a line
 * further down, which quotes somebody.
 */
const PREAMBLE_LINE = /^(?:(?:Of course|Certainly|Sure|Absolutely)[.!,]?[ \t]*)?(?:Here is (?:a |the )?(?:detailed |comprehensive |updated )?page|I've (?:created|updated|written|prepared) (?:a |the )?(?:detailed |comprehensive )?brain page)(?: (?:for|about|on)(?: \p{L}[\p{L}\p{M}'’-]*){1,3})?[.:!]?\s*$/iu;

/** The page without the preamble lines at its top (below a frontmatter block when it has one). */
function stripPreambles(content: string): string {
  const lines = content.split("\n");
  let start = 0;
  if (lines[0]!.trim() === "---") start = lines.findIndex((l, i) => i > 0 && l.trim() === "---") + 1;
  while (start < lines.length && lines[start]!.trim() === "") start++;
  let end = start;
  while (end < lines.length && PREAMBLE_LINE.test(lines[end]!)) {
    const blank = end + 1;
    let next = blank;
    while (next < lines.length && lines[next]!.trim() === "") next++;
    // Right above more text it is that paragraph's first line; with nothing below it, it is all the page says.
    if (next === lines.length || (next === blank && !/^(?:#{1,6}[ \t]|`{3}|~{3}|---\s*$)/.test(lines[next]!))) break;
    end = next;
  }
  return end === start ? content : [...lines.slice(0, start), ...lines.slice(end)].join("\n");
}

/**
 * Does this line open a `[Source:` that it never closes?
 *
 * The obvious spelling, `/\[Source:[^\]]*$/`, asks the same question but pays
 * for it quadratically: every `[Source:` is a fresh start position, and from
 * each one the unbounded `[^\]]*` walks the whole rest of the line before `$`
 * fails. A line of `[Source:` repeated is the adversarial shape — 64 K of them
 * measured 11.7 s, squaring cleanly across sizes.
 *
 * `]` never occurs inside the literal `[Source:`, so every occurrence lies
 * wholly before or wholly after the line's LAST `]`. The unclosed ones are
 * therefore exactly those in the tail past it, which two index scans settle in
 * one pass. Same accepted language as the regex — no length bound, so a long
 * unclosed citation (precisely what the rule is for) still gets flagged.
 */
function hasUnclosedCitation(line: string): boolean {
  return line.includes("[Source:", line.lastIndexOf("]") + 1);
}

/** The fence marker a line starts with, and whether it carries an info string (only an opener may). */
function fenceOf(line: string): { marker: string; info: boolean } | null {
  const text = line.trim();
  const marker = /^(?:`{3,}|~{3,})/.exec(text)?.[0];
  return marker ? { marker, info: text !== marker } : null;
}

function closes(fence: { marker: string; info: boolean }, open: string): boolean {
  return !fence.info && fence.marker[0] === open[0] && fence.marker.length >= open.length;
}

/**
 * The page inside a ```markdown fence that wraps all of it, or null. Only the
 * opening fence's own closer counts, and it must be the last line: a page that
 * starts with a markdown sample and ends with another code block is not
 * wrapped. A fence with an info string inside opens a block of its own.
 */
function unwrapPage(content: string): string | null {
  const lines = content.trim().split("\n");
  const outer = /^(`{3,}|~{3,})(?:markdown|md)\s*$/.exec(lines[0]!);
  if (!outer) return null;
  const open = [outer[1]!];
  for (let i = 1; i < lines.length; i++) {
    const fence = fenceOf(lines[i]!);
    if (!fence) continue;
    if (closes(fence, open.at(-1)!)) open.pop();
    else if (fence.info) open.push(fence.marker);
    if (open.length === 0) return i === lines.length - 1 ? lines.slice(1, i).join("\n") : null;
  }
  return null;
}

/** Runs of blank lines become one, except inside a fenced block, which is kept as written. */
function collapseBlankLines(content: string): string {
  const out: string[] = [];
  let open: string | null = null;
  for (const line of content.split("\n")) {
    const fence = fenceOf(line);
    if (open === null && line === "" && out.at(-1) === "") continue;
    out.push(line);
    if (!fence) continue;
    if (open === null) open = fence.marker;
    else if (closes(fence, open)) open = null;
  }
  return out.join("\n");
}

/** Lint raw markdown content → deterministic issue list (pure). */
export function lintContent(content: string, filePath: string): ContentLintIssue[] {
  const issues: ContentLintIssue[] = [];
  const lines = content.split("\n");

  // LLM preamble artifacts ("Of course! Here is ...").
  const unprefaced = stripPreambles(content);
  const wrapped = unwrapPage(unprefaced);
  if (unprefaced !== content || (wrapped !== null && stripPreambles(wrapped) !== wrapped)) {
    issues.push({
      file: filePath,
      line: 1,
      rule: "llm-preamble",
      message: 'LLM preamble artifact detected (e.g., "Of course! Here is...")',
      fixable: true,
    });
  }

  // Whole page wrapped in ```markdown fences (LLM artifact).
  if (wrapped !== null) {
    issues.push({
      file: filePath,
      line: 1,
      rule: "code-fence-wrap",
      message: "Page wrapped in ```markdown code fences (LLM artifact)",
      fixable: true,
    });
  }

  // Placeholder dates left unfilled.
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (/\bYYYY-MM-DD\b/.test(l) || /\bXX-XX\b/.test(l) || /\b\d{4}-XX-XX\b/.test(l)) {
      issues.push({
        file: filePath,
        line: i + 1,
        rule: "placeholder-date",
        message: `Placeholder date found: ${l.trim().slice(0, 60)}`,
        fixable: false,
      });
    }
  }

  // Frontmatter presence + required fields.
  if (content.startsWith("---")) {
    const fmEnd = content.indexOf("---", 3);
    if (fmEnd > 0) {
      const fm = content.slice(3, fmEnd);
      if (!/^title:/m.test(fm)) {
        issues.push({
          file: filePath,
          line: 1,
          rule: "missing-title",
          message: "Frontmatter missing required field: title",
          fixable: false,
        });
      }
      if (!/^type:/m.test(fm)) {
        issues.push({
          file: filePath,
          line: 1,
          rule: "missing-type",
          message: "Frontmatter missing required field: type",
          fixable: false,
        });
      }
      if (!/^created:/m.test(fm)) {
        issues.push({
          file: filePath,
          line: 1,
          rule: "missing-created",
          message: "Frontmatter missing required field: created",
          fixable: false,
        });
      }
    }
  } else {
    issues.push({
      file: filePath,
      line: 1,
      rule: "no-frontmatter",
      message: "Page has no YAML frontmatter",
      fixable: false,
    });
  }

  // Unclosed [Source: ...] citations.
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (
      hasUnclosedCitation(line) &&
      // `[^[]*` already covers the leading whitespace a wrapped citation line
      // carries — spelling it as `\s*[^[]*` only bought polynomial backtracking.
      !(i + 1 < lines.length && /^[^[]*\]/.test(lines[i + 1]!))
    ) {
      issues.push({
        file: filePath,
        line: i + 1,
        rule: "broken-citation",
        message: "Unclosed [Source: ...] citation",
        fixable: false,
      });
    }
  }

  // Empty / stub sections.
  // Measured linear through lintContent: 0.9 ms at 400 KB of `##` + a space
  // run, ratio 1.98 on a doubling (0.1 / 0.2 / 0.5 / 0.9 ms at 50/100/200/400
  // KB). `\s+` and `.+` do overlap, but the pair can never fail together: `.+`
  // stops at the line end and `$` accepts there under /m, so once `\s+` has
  // given back a single character the match SUCCEEDS. There is no rejecting
  // suffix to backtrack toward, which is what the rule assumes exists.
  // eslint-disable-next-line regexp/no-super-linear-backtracking
  const sectionPattern = /^##\s+(.+)$/gm;
  for (const m of content.matchAll(sectionPattern)) {
    const start = m.index + m[0].length;
    const nextSection = content.indexOf("\n## ", start);
    const body = content.slice(start, nextSection > 0 ? nextSection : undefined).trim();
    if (body === "" || body === "[No data yet]" || body === "*[To be filled by agent]*") {
      const lineNum = content.slice(0, m.index).split("\n").length;
      issues.push({
        file: filePath,
        line: lineNum,
        rule: "empty-section",
        message: `Empty section: ## ${m[1]}`,
        fixable: false,
      });
    }
  }

  return issues;
}

/** Auto-repair the fixable issues (LLM preambles, code-fence wrap). Pure. */
export function fixContent(content: string): string {
  let fixed = stripPreambles(content);
  // Until nothing wraps it, so a second run changes nothing.
  for (let inner = unwrapPage(fixed); inner !== null; inner = unwrapPage(fixed)) fixed = stripPreambles(inner);
  // Collapse the blank-line craters the removals leave behind.
  return collapseBlankLines(fixed).trim() + "\n";
}
