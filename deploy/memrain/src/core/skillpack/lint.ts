/**
 * skillpack/lint.ts — the pack honesty lint.
 *
 * Agents follow served skills literally, so every MCP tool a skill declares
 * and every `memrain <cmd> [<sub>]` it tells an agent to run must exist (the
 * pre-rename `memex <cmd>` spelling in stored skill pages counts too). The
 * lint checks both against the real surfaces (OPERATIONS and CLI_COMMANDS),
 * and every `--flag` on such a command line against what the dispatcher
 * accepts for that command (COMMAND_FLAGS, via commandAcceptsFlag).
 * Tool-call examples (`tool_name {json}`, `memrain call tool '{json}'`) are
 * checked too: dispatch refuses undeclared argument keys, so an example that
 * uses one teaches the agent a call that always fails.
 * References are only taken from inline code spans and fenced blocks: prose
 * that merely mentions memrain is not an instruction to run something.
 * Across skills, triggers must route to one skill: the same trigger in two
 * skills is an error, one skill's trigger inside another's is a warning.
 * A skill that declares an operator-only tool is a warning: tenants are
 * served the skill but refused the tool.
 * A skill loads whole on every task that uses it, so a routable skill file
 * over 16 KB needs a ceiling row in `skill-budgets.tsv`, and stays under it.
 * Companion docs (any other `*.md` in a skill folder, such as hardening.md)
 * get the same command and tool-call checks, and a relative link from a
 * skill file to a companion that is not there is an error. A skill that
 * spends money or sends data out must carry the ask-before rule.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { readSkillText } from "./read-text.ts";
import { CLI_COMMANDS, type CliCommandSpec } from "../../cli-commands.ts";
import { COMMAND_FLAGS, SUBCOMMAND_FLAGS, commandAcceptsFlag } from "../../cli-args.ts";
import { nearest } from "../did-you-mean.ts";
import { OPERATIONS } from "../../mcp/operations.ts";
import { OPERATOR_ONLY_TOOLS } from "../../mcp/visibility.ts";
import { parseSkillFrontmatter } from "./frontmatter.ts";
import { containsWords, normalizeTrigger } from "./routing-eval.ts";
import { LEGACY_CLI_WORD } from "../brand.ts";

export type SkillLintRule =
  | "frontmatter-missing"
  | "name-mismatch"
  | "unknown-tool"
  | "unknown-cli-command"
  | "unknown-cli-subcommand"
  | "unknown-cli-flag"
  | "unknown-call-tool"
  | "unknown-tool-arg"
  | "trigger-overlap"
  | "operator-only-tool"
  | "skill-too-large"
  | "skill-description-too-large"
  | "skill-budget-invalid"
  | "skill-budget-stale"
  | "companion-missing"
  | "ask-before-missing"
  | "unreadable";

export interface SkillLintIssue {
  /** Skill slug, `<skill>/<file>` for a companion doc, or the pack-relative path for `_*.md` / conventions docs. */
  slug: string;
  rule: SkillLintRule;
  detail: string;
  /** 1-based line in the file. */
  line: number;
  /** Absent = an error. A warning is reported but does not fail the lint. */
  severity?: "warn";
}

export interface SkillLintResult {
  /** No errors; warnings alone leave the lint passing. */
  ok: boolean;
  /** Routable skills linted (shared docs are scanned but not counted). */
  skills: number;
  issues: SkillLintIssue[];
}

export interface SkillLintOptions {
  opNames?: ReadonlySet<string>;
  /** Declared argument keys per tool; a tool missing here is not key-checked. */
  opParams?: ReadonlyMap<string, ReadonlySet<string>>;
  cliCommands?: Readonly<Record<string, CliCommandSpec>>;
  /** Tools a tenant may never call; a skill declaring one gets a warning. */
  operatorOnlyTools?: ReadonlySet<string>;
}

export interface CliReference {
  command: string;
  subcommand: string | null;
  /** `--flag` words on the same command line, without `=value`. */
  flags: string[];
  line: number;
}

export interface ToolCallExample {
  tool: string;
  /** Top-level keys of the example's argument object, in order. */
  keys: string[];
  /** True for `memrain call <tool>`, where the tool name itself must exist. */
  viaCli: boolean;
  line: number;
}

/** Longest token worth reading; a longer one is not a command word. */
const MAX_TOKEN = 64;

/** The names a skill may address the CLI by. */
const CLI_WORDS = ["memrain", LEGACY_CLI_WORD] as const;

/**
 * Every occurrence of any needle, in text order. Each needle's next position
 * is searched for only after the previous one is consumed, so the text is
 * scanned once per needle, not once per hit.
 */
function* occurrences(text: string, needles: readonly string[]): Generator<{ at: number; end: number }> {
  const next = needles.map((n) => text.indexOf(n));
  for (;;) {
    let best = -1;
    for (let i = 0; i < needles.length; i++) {
      const at = next[i]!;
      if (at !== -1 && (best === -1 || at < next[best]!)) best = i;
    }
    if (best === -1) return;
    const at = next[best]!;
    const end = at + needles[best]!.length;
    next[best] = text.indexOf(needles[best]!, end);
    yield { at, end };
  }
}

function isWordChar(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  return /[\w.-]/.test(ch);
}

function isCommandWord(token: string): boolean {
  return token.length > 0 && token.length <= MAX_TOKEN && /^[a-z][a-z0-9-]*$/.test(token);
}

function stripTrailingPunctuation(token: string): string {
  let end = token.length;
  while (end > 0 && ")];,.:\"'`".includes(token[end - 1]!)) end--;
  return token.slice(0, end);
}

/** Read up to `count` whitespace-separated tokens starting at `from`. */
function readTokens(text: string, from: number, count: number): string[] {
  const tokens: string[] = [];
  let i = from;
  while (tokens.length < count && i < text.length) {
    while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
    if (i >= text.length) break;
    const start = i;
    while (i < text.length && text[i] !== " " && text[i] !== "\t" && i - start <= MAX_TOKEN) i++;
    // An over-long token is not a word; skip the rest of it without reading
    // it into memory, and stop — whatever follows is not a command line.
    if (i - start > MAX_TOKEN) {
      tokens.push("");
      break;
    }
    tokens.push(text.slice(start, i));
  }
  return tokens;
}

/** Characters that end a shell command when they open a word. */
const SHELL_STOPS = new Set(["|", ";", "&", ">", "<", ")", "#", "`"]);

const FLAG_RE = /^--[a-z][a-z0-9-]*$/;

/**
 * The `--flags` of the command line starting at `from`, and where the line
 * ends: at a shell separator, a comment, or an unquoted `memrain`/`memex`
 * word (the next command). Quote-aware, so a flag-looking word inside a
 * quoted argument (`--args '{"q": "a --b"}'`) is not a flag, and a quoted
 * `memrain ...` is part of this line, not a command of its own. `<word>`
 * placeholders are words, not redirections. Reads each character once.
 */
function scanFlags(text: string, from: number): { flags: string[]; end: number } {
  const flags: string[] = [];
  let i = from;
  while (i < text.length) {
    const c = text[i]!;
    if (c === " " || c === "\t") {
      i++;
      continue;
    }
    const placeholder = c === "<" && /[a-z]/i.test(text[i + 1] ?? "");
    if (SHELL_STOPS.has(c) && !placeholder) break;
    const start = i;
    let word = "";
    let quoted = false;
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === "'" || ch === "\"") {
        // A quoted argument is not a flag; a quoted value (`--k="5"`) is.
        if (i === start) quoted = true;
        i++;
        while (i < text.length && text[i] !== ch) i++;
        i++;
        continue;
      }
      if (ch === " " || ch === "\t") break;
      if (ch === "<" && /[a-z]/i.test(text[i + 1] ?? "")) {
        while (i < text.length && text[i] !== ">" && text[i] !== " ") i++;
        if (text[i] === ">") i++;
        word += "<";
        continue;
      }
      if (SHELL_STOPS.has(ch) && ch !== "#") break;
      word += ch;
      i++;
    }
    if (!quoted && CLI_WORDS.includes(word as (typeof CLI_WORDS)[number])) return { flags, end: start };
    if (quoted || !word.startsWith("--")) continue;
    const eq = word.indexOf("=");
    const flag = stripTrailingPunctuation(eq === -1 ? word : word.slice(0, eq));
    if (FLAG_RE.test(flag)) flags.push(flag);
  }
  return { flags, end: i };
}

function scanCode(text: string, line: number, out: CliReference[]): void {
  // A `memrain` inside an earlier command's quoted argument is part of that
  // command line, not a reference of its own.
  let consumedUntil = 0;
  for (const { at: k, end } of occurrences(text, CLI_WORDS)) {
    if (k < consumedUntil) continue;
    if (text[end] !== " ") continue;
    if (k > 0 && isWordChar(text[k - 1])) continue;
    const [first = "", second = ""] = readTokens(text, end + 1, 2);
    const command = stripTrailingPunctuation(first);
    if (!isCommandWord(command)) continue;
    // `memrain doctor, then ...` or `memrain doctor` inside a quoted example: the
    // punctuation closed the reference, so the next word is prose.
    const closed = command.length !== first.length;
    const sub = closed ? "" : stripTrailingPunctuation(second);
    let flags: string[] = [];
    if (!closed) {
      const scanned = scanFlags(text, end + 1);
      flags = scanned.flags;
      consumedUntil = scanned.end;
    }
    out.push({ command, subcommand: isCommandWord(sub) ? sub : null, flags, line });
  }
}

/**
 * Where a shell/markdown comment starts on a fenced line (`# ...` at the start
 * or after whitespace); a comment that talks about memrain is not a command.
 */
function commentStart(line: string): number {
  let idx = line.indexOf("#");
  while (idx > 0 && line[idx - 1] !== " " && line[idx - 1] !== "\t") {
    idx = line.indexOf("#", idx + 1);
  }
  return idx === -1 ? line.length : idx;
}

type SegmentVisitor = (code: string, line: number) => void;

/**
 * Hand every code segment — fenced lines (minus a trailing comment) and inline
 * code spans — to `visit`. A fenced line ending in `\` is joined with the
 * lines it continues and reported at its first line, so a flag on a
 * continuation line is checked with its command. Linear: fences are tracked
 * line by line and backtick runs are paired through a precomputed
 * next-run-of-the-same-length table.
 */
function forEachCodeSegment(markdown: string, firstLine: number, visit: SegmentVisitor): void {
  const lines = markdown.split("\n");
  let fence: string | null = null;
  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx] ?? "";
    const lineNo = firstLine + idx;
    const t = raw.trimStart();
    const marker = t.startsWith("```") ? "```" : t.startsWith("~~~") ? "~~~" : null;
    if (marker !== null) {
      if (fence === null) fence = marker;
      else if (marker === fence) fence = null;
      continue;
    }
    if (fence !== null) {
      const parts = [raw.slice(0, commentStart(raw)).trimEnd()];
      while (parts[parts.length - 1]!.endsWith("\\") && idx + 1 < lines.length && !(lines[idx + 1] ?? "").trimStart().startsWith(fence)) {
        parts[parts.length - 1] = parts[parts.length - 1]!.slice(0, -1);
        const next = lines[++idx] ?? "";
        parts.push(next.slice(0, commentStart(next)).trim());
      }
      visit(parts.join(" "), lineNo);
      continue;
    }
    forEachInlineSpan(raw, lineNo, visit);
  }
}

/** Collect `memrain <cmd> [<sub>]` references from fenced blocks and inline code spans. */
export function extractCliReferences(markdown: string, firstLine = 1): CliReference[] {
  const out: CliReference[] = [];
  forEachCodeSegment(markdown, firstLine, (code, line) => scanCode(code, line, out));
  return out;
}

function forEachInlineSpan(text: string, line: number, visit: SegmentVisitor): void {
  if (!text.includes("`")) return;
  const runs: { at: number; len: number }[] = [];
  for (let i = 0; i < text.length; ) {
    if (text[i] !== "`") {
      i++;
      continue;
    }
    const at = i;
    while (i < text.length && text[i] === "`") i++;
    runs.push({ at, len: i - at });
  }
  const nextSame = Array.from<number>({ length: runs.length }).fill(-1);
  const seen = new Map<number, number>();
  for (let r = runs.length - 1; r >= 0; r--) {
    const len = runs[r]!.len;
    nextSame[r] = seen.get(len) ?? -1;
    seen.set(len, r);
  }
  for (let r = 0; r < runs.length; ) {
    const close = nextSame[r]!;
    if (close === -1) {
      r++;
      continue;
    }
    const open = runs[r]!;
    visit(text.slice(open.at + open.len, runs[close]!.at), line);
    r = close + 1;
  }
}

function isToolChar(ch: string | undefined): boolean {
  return ch !== undefined && ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "_");
}

function isToolName(token: string): boolean {
  return token.length > 0 && token.length <= MAX_TOKEN && /^[a-z][a-z0-9_]*$/.test(token);
}

/**
 * Top-level keys of the object opening at `open`, and where the scan stopped.
 * Lenient on purpose: examples carry placeholders (`[...]`, `ID`, `...`) that
 * are not JSON, so only `"key":` pairs at depth 1 are read.
 */
function objectKeys(text: string, open: number): { keys: string[]; end: number } {
  const keys: string[] = [];
  let depth = 0;
  let i = open;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "{" || ch === "[") {
      depth++;
      i++;
      continue;
    }
    if (ch === "}" || ch === "]") {
      depth--;
      i++;
      if (depth === 0) break;
      continue;
    }
    if (ch !== "\"") {
      i++;
      continue;
    }
    const start = i + 1;
    i = start;
    while (i < text.length && text[i] !== "\"") i += text[i] === "\\" ? 2 : 1;
    const key = text.slice(start, i);
    i++;
    if (depth !== 1) continue;
    let j = i;
    while (text[j] === " " || text[j] === "\t") j++;
    if (text[j] === ":") keys.push(key);
  }
  return { keys, end: i };
}

function scanToolCalls(text: string, line: number, opNames: ReadonlySet<string>, out: ToolCallExample[]): void {
  // `memrain call <tool> ['{json}']`: the tool name is an instruction on its own.
  const cliObjects = new Map<number, number>();
  for (const { at: k, end } of occurrences(text, CLI_WORDS.map((w) => `${w} call`))) {
    if (k > 0 && isWordChar(text[k - 1])) continue;
    if (text[end] !== " ") continue;
    const [first = "", second = ""] = readTokens(text, end + 1, 2);
    const tool = stripTrailingPunctuation(first);
    if (!isToolName(tool)) continue;
    const example: ToolCallExample = { tool, keys: [], viaCli: true, line };
    out.push(example);
    if (tool.length !== first.length || !second.startsWith("'{")) continue;
    cliObjects.set(text.indexOf("'{", end + 1 + first.length) + 1, out.length - 1);
  }
  // `tool_name {json}`, plus the objects of the `memrain call` lines above. An
  // object nested inside one already read is an argument value, not a call.
  let scannedUntil = 0;
  for (let b = text.indexOf("{"); b !== -1; b = text.indexOf("{", b + 1)) {
    if (b < scannedUntil) continue;
    const cli = cliObjects.get(b);
    if (cli !== undefined) {
      const { keys, end } = objectKeys(text, b);
      out[cli]!.keys = keys;
      scannedUntil = end;
      continue;
    }
    let w = b;
    while (w > 0 && (text[w - 1] === " " || text[w - 1] === "\t")) w--;
    if (w === b) continue;
    const nameEnd = w;
    while (w > 0 && nameEnd - w <= MAX_TOKEN && isToolChar(text[w - 1])) w--;
    if (w > 0 && isWordChar(text[w - 1])) continue;
    const tool = text.slice(w, nameEnd);
    if (!opNames.has(tool)) continue;
    const { keys, end } = objectKeys(text, b);
    out.push({ tool, keys, viaCli: false, line });
    scannedUntil = end;
  }
}

/**
 * Collect tool-call examples from fenced blocks and inline code spans: every
 * `memrain call <tool>`, and every `<tool> {json}` whose tool is in `opNames`.
 * Linear: each `{` is looked back from once over the gap since the previous
 * one, and an argument object is read once.
 */
export function extractToolCalls(
  markdown: string,
  opNames: ReadonlySet<string>,
  firstLine = 1,
): ToolCallExample[] {
  const out: ToolCallExample[] = [];
  forEachCodeSegment(markdown, firstLine, (code, line) => scanToolCalls(code, line, opNames, out));
  return out;
}

function checkToolCalls(
  slug: string,
  calls: readonly ToolCallExample[],
  opNames: ReadonlySet<string>,
  opParams: ReadonlyMap<string, ReadonlySet<string>>,
  issues: SkillLintIssue[],
): void {
  for (const call of calls) {
    if (!opNames.has(call.tool)) {
      if (call.viaCli) {
        issues.push({ slug, rule: "unknown-call-tool", detail: `memrain call ${call.tool}`, line: call.line });
      }
      continue;
    }
    const declared = opParams.get(call.tool);
    if (declared === undefined) continue;
    for (const key of call.keys) {
      if (declared.has(key)) continue;
      issues.push({ slug, rule: "unknown-tool-arg", detail: `${call.tool} ${key}`, line: call.line });
    }
  }
}

function checkReferences(
  slug: string,
  refs: readonly CliReference[],
  table: Readonly<Record<string, CliCommandSpec>>,
  issues: SkillLintIssue[],
): void {
  for (const ref of refs) {
    const spec = Object.hasOwn(table, ref.command) ? table[ref.command] : undefined;
    if (spec === undefined) {
      issues.push({
        slug,
        rule: "unknown-cli-command",
        detail: `memrain ${ref.command}`,
        line: ref.line,
      });
      continue;
    }
    if (ref.subcommand !== null && !spec.freePositional && !spec.subcommands.includes(ref.subcommand)) {
      issues.push({
        slug,
        rule: "unknown-cli-subcommand",
        detail: `memrain ${ref.command} ${ref.subcommand}`,
        line: ref.line,
      });
    }
    checkFlags(slug, ref, issues);
  }
}

/**
 * Every flag the dispatcher would refuse for this command: the lint asks the
 * same question `validateFlags` answers at run time. A command with no flag
 * row of its own is not checked.
 */
function checkFlags(slug: string, ref: CliReference, issues: SkillLintIssue[]): void {
  for (const flag of ref.flags) {
    if (commandAcceptsFlag(ref.command, flag, ref.subcommand) !== false) continue;
    const only = SUBCOMMAND_FLAGS.get(ref.command)?.get(flag);
    const hint = only === undefined ? nearest(flag, COMMAND_FLAGS.get(ref.command) ?? []) : null;
    const note = only !== undefined
      ? ` (only '${ref.command} ${only}' reads it)`
      : hint === null ? "" : ` (did you mean ${hint}?)`;
    issues.push({
      slug,
      rule: "unknown-cli-flag",
      detail: `memrain ${ref.command} ${flag}${note}`,
      line: ref.line,
    });
  }
}

interface PackSurfaces {
  opNames: ReadonlySet<string>;
  operatorOnly: ReadonlySet<string>;
  opParams: ReadonlyMap<string, ReadonlySet<string>>;
  table: Readonly<Record<string, CliCommandSpec>>;
}

/** Command references and tool-call examples: the checks every served doc gets. */
function checkBody(slug: string, text: string, surfaces: PackSurfaces, issues: SkillLintIssue[]): void {
  checkReferences(slug, extractCliReferences(text), surfaces.table, issues);
  checkToolCalls(slug, extractToolCalls(text, surfaces.opNames), surfaces.opNames, surfaces.opParams, issues);
}

interface SkillTriggerLines {
  slug: string;
  triggers: readonly string[];
  line: number;
}

/**
 * Tools whose call costs money: think and extract_facts are paid model calls,
 * submit_agent runs a paid research agent, chronicle_backfill enqueues one
 * paid extraction per page, and jobs_submit can queue any handler kind,
 * paid ones included. Kept small on purpose: find_contradictions and
 * advisor read without a model, and query's paid expansion is the
 * budget-guarded default of every search, not a step worth a question.
 * No MCP tool sends data outside the brain; a skill that does so through
 * the client's own tools says so with `sends: true` in its frontmatter.
 */
export const SPEND_OR_SEND_TOOLS: ReadonlySet<string> = new Set([
  "think",
  "extract_facts",
  "submit_agent",
  "jobs_submit",
  "chronicle_backfill",
]);

export const ASK_BEFORE_DOC = "conventions/ask-before-acting.md";

/** A pointer to the shared rule, or the rule said in place. */
const ASK_BEFORE_RE = /conventions\/ask-before-acting|\bask\b[^.\n]{0,40}\bbefore\b/i;
/** "do not ask before sending" says the opposite of the rule, so it does not count. */
const ASK_BEFORE_NEGATED_RE = /\b(?:do not|don't|never|no need to|without)\s+(?:\w+\s+){0,2}ask/i;

/** True when some line points at the shared rule, or states it without negating it. */
function statesAskBefore(text: string): boolean {
  return text.split("\n").some((line) => ASK_BEFORE_RE.test(line) && (line.includes("conventions/ask-before-acting") || !ASK_BEFORE_NEGATED_RE.test(line)));
}

function declaresSends(fm: NonNullable<ReturnType<typeof parseSkillFrontmatter>>): boolean {
  const scalar = fm.scalars["sends"];
  if (scalar !== undefined) return scalar !== "" && scalar !== "false";
  return (fm.lists["sends"] ?? []).length > 0;
}

/**
 * A skill whose steps spend or send must tell the agent to ask first: by
 * pointing at the shared rule or by saying it.
 */
function checkAskBefore(
  slug: string,
  fm: NonNullable<ReturnType<typeof parseSkillFrontmatter>>,
  text: string,
  issues: SkillLintIssue[],
): void {
  const spends = fm.tools.filter((t) => SPEND_OR_SEND_TOOLS.has(t));
  const sends = declaresSends(fm);
  if ((spends.length === 0 && !sends) || statesAskBefore(text)) return;
  const why = [...spends, ...(sends ? ["sends: true"] : [])].join(", ");
  issues.push({
    slug,
    rule: "ask-before-missing",
    detail: `${why}: point to ${ASK_BEFORE_DOC} or say when to ask the user first`,
    line: spends.length > 0 ? fm.keyLines["tools"] ?? 1 : fm.keyLines["sends"] ?? 1,
  });
}

/**
 * Relative `.md` links that point inside the skill folder at a file that is
 * not there: an agent told to read it finds nothing. `rel` is the linking
 * file's path inside the folder; fenced lines and code spans are code, not
 * links.
 */
function checkCompanionLinks(
  skillDir: string,
  slug: string,
  rel: string,
  text: string,
  issues: SkillLintIssue[],
): void {
  const lines = text.split("\n");
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const t = (lines[i] ?? "").trimStart();
    const marker = t.startsWith("```") ? "```" : t.startsWith("~~~") ? "~~~" : null;
    if (marker !== null) {
      if (fence === null) fence = marker;
      else if (marker === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;
    // A link inside an inline code span is an example, not a link.
    const prose = (lines[i] ?? "").replace(/`[^`]*`/g, "");
    for (const m of prose.matchAll(/\]\(([^)\s]+)\)/g)) {
      const link = m[1]!.split("#")[0]!;
      if (!link.endsWith(".md") || /^[a-z][a-z0-9+.-]*:/i.test(link) || link.startsWith("/") || /[<{$]/.test(link)) continue;
      const target = posix.normalize(posix.join(posix.dirname(rel), link));
      if (target.startsWith("../") || target === "..") continue; // outside the folder: not a companion
      if (existsSync(join(skillDir, target))) continue;
      issues.push({ slug, rule: "companion-missing", detail: `${m[1]} (no ${target} in the skill folder)`, line: i + 1 });
    }
  }
}

/** Every `*.md` in a skill folder but its SKILL.md, as folder-relative paths, sorted. */
function companionDocs(skillDir: string): string[] {
  return (readdirSync(skillDir, { recursive: true }) as string[])
    .map((p) => p.split("\\").join("/"))
    .filter((p) => p.endsWith(".md") && p !== "SKILL.md" && !p.split("/").some((part) => part.startsWith(".")))
    .sort();
}

/** Lint one routable skill; returns its triggers for the cross-skill check. */
function lintSkillFile(
  slug: string,
  text: string,
  surfaces: PackSurfaces,
  issues: SkillLintIssue[],
): SkillTriggerLines | null {
  const fm = parseSkillFrontmatter(text);
  if (fm === null) {
    issues.push({
      slug,
      rule: "frontmatter-missing",
      detail: "skill must open with a `---` frontmatter block",
      line: 1,
    });
    checkBody(slug, text, surfaces, issues);
    return null;
  }
  if (fm.name !== slug) {
    issues.push({
      slug,
      rule: "name-mismatch",
      detail: fm.name === null ? "frontmatter has no name" : `name '${fm.name}' is not the slug`,
      line: fm.keyLines["name"] ?? 1,
    });
  }
  for (const tool of fm.tools) {
    if (surfaces.operatorOnly.has(tool)) {
      issues.push({
        slug,
        rule: "operator-only-tool",
        detail: tool,
        line: fm.keyLines["tools"] ?? 1,
        severity: "warn",
      });
    }
    if (surfaces.opNames.has(tool)) continue;
    issues.push({
      slug,
      rule: "unknown-tool",
      detail: tool,
      line: fm.keyLines["tools"] ?? 1,
    });
  }
  // Descriptions and triggers are served too, so the frontmatter is scanned
  // for command references along with the body.
  checkBody(slug, text, surfaces, issues);
  checkAskBefore(slug, fm, text, issues);
  return { slug, triggers: fm.triggers, line: fm.keyLines["triggers"] ?? 1 };
}

/**
 * Every trigger that cannot route to one skill. The same normalised trigger
 * in two skills is an error (the router can only call it ambiguous); one
 * skill's trigger appearing as whole words inside another skill's is a
 * warning (the longer trigger wins, so the shorter one loses those requests).
 * Reported on the later skill of each pair, in slug order.
 */
function checkTriggerOverlap(skills: readonly SkillTriggerLines[], issues: SkillLintIssue[]): void {
  const all = skills.flatMap((s) =>
    [...new Set(s.triggers.map(normalizeTrigger))]
      .filter((t) => t.length > 0)
      .map((t) => ({ slug: s.slug, trigger: t, line: s.line })),
  );
  const firstOwner = new Map<string, string>();
  for (const a of all) {
    const owner = firstOwner.get(a.trigger);
    if (owner === undefined) {
      firstOwner.set(a.trigger, a.slug);
    } else if (owner !== a.slug) {
      issues.push({
        slug: a.slug,
        rule: "trigger-overlap",
        detail: `"${a.trigger}" is also a trigger of ${owner}`,
        line: a.line,
      });
    }
  }
  for (const a of all) {
    for (const b of all) {
      if (a.slug === b.slug || a.trigger === b.trigger || !containsWords(b.trigger, a.trigger)) continue;
      issues.push({
        slug: b.slug,
        rule: "trigger-overlap",
        detail: `"${b.trigger}" contains "${a.trigger}", a trigger of ${a.slug}`,
        line: b.line,
        severity: "warn",
      });
    }
  }
}

/**
 * Read a pack file. A file that exists but cannot be read is an issue, not a
 * skip: the server would fail to serve it, and a silently skipped skill would
 * let the lint pass on a pack it never checked.
 */
function readText(file: string, slug: string, issues: SkillLintIssue[], skillsDir: string): string | null {
  try {
    return readSkillText(file, skillsDir);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    issues.push({ slug, rule: "unreadable", detail: code ?? String(e), line: 1 });
    return null;
  }
}

/** Bytes a routable skill may hold without a row in the budgets file. */
export const SKILL_SIZE_CAP = 16_384;
/** Descriptions are served by `list_skills` and loaded into every session, so they get their own cap. */
export const SKILL_DESCRIPTION_CAP = 1_024;
export const SKILL_BUDGETS_FILE = "skill-budgets.tsv";

interface SkillBudget {
  max: number;
  line: number;
}

/**
 * Read `skill-budgets.tsv`: `<slug> TAB <max bytes> TAB <note>` per line, `#`
 * comments and blank lines skipped. A bad or repeated row is an error, not a
 * skip: a typo there would otherwise lift the cap silently.
 */
function readBudgets(skillsDir: string, issues: SkillLintIssue[]): Map<string, SkillBudget> {
  const budgets = new Map<string, SkillBudget>();
  const file = join(skillsDir, SKILL_BUDGETS_FILE);
  if (!existsSync(file)) return budgets;
  const lines = readFileSync(file, "utf8").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = (lines[i] ?? "").replace(/\r$/, "");
    if (raw.trim() === "" || raw.startsWith("#")) continue;
    const [slug = "", max = "", note = ""] = raw.split("\t");
    const bad = (detail: string): void => {
      issues.push({ slug: SKILL_BUDGETS_FILE, rule: "skill-budget-invalid", detail, line: i + 1 });
    };
    if (!/^[a-z0-9][a-z0-9-]*$/.test(slug) || !/^[1-9]\d{0,6}$/.test(max) || note.trim() === "") {
      bad("expected <skill> TAB <max bytes> TAB <note>");
    } else if (budgets.has(slug)) {
      bad(`${slug} has a row already`);
    } else {
      budgets.set(slug, { max: Number(max), line: i + 1 });
    }
  }
  return budgets;
}

/** The size ceiling: 16 KB, or the skill's row in the budgets file. */
function checkSize(
  slug: string,
  bytes: number,
  budgets: ReadonlyMap<string, SkillBudget>,
  issues: SkillLintIssue[],
): void {
  const row = budgets.get(slug);
  if (row === undefined) {
    if (bytes <= SKILL_SIZE_CAP) return;
    issues.push({
      slug,
      rule: "skill-too-large",
      detail: `${bytes} bytes, over the ${SKILL_SIZE_CAP}-byte cap (no row in ${SKILL_BUDGETS_FILE})`,
      line: 1,
    });
    return;
  }
  if (bytes > row.max) {
    issues.push({
      slug,
      rule: "skill-too-large",
      detail: `${bytes} bytes, over its ${row.max}-byte ceiling in ${SKILL_BUDGETS_FILE}`,
      line: 1,
    });
  }
}

function checkDescriptionSize(slug: string, text: string, issues: SkillLintIssue[]): void {
  const fm = parseSkillFrontmatter(text);
  if (fm === null) return; // frontmatter-missing is reported by lintSkillFile
  const bytes = Buffer.byteLength((fm.description ?? "").trim());
  if (bytes <= SKILL_DESCRIPTION_CAP) return;
  issues.push({
    slug,
    rule: "skill-description-too-large",
    detail: `description is ${bytes} bytes, over the ${SKILL_DESCRIPTION_CAP}-byte cap; move detail into the body`,
    line: fm.keyLines["description"] ?? 1,
  });
}

/** Rows the default cap now covers, or that name no skill: advice, not failure. */
function checkStaleBudgets(
  budgets: ReadonlyMap<string, SkillBudget>,
  sizes: ReadonlyMap<string, number>,
  issues: SkillLintIssue[],
): void {
  for (const [slug, row] of budgets) {
    const bytes = sizes.get(slug);
    if (bytes !== undefined && bytes > SKILL_SIZE_CAP) continue;
    issues.push({
      slug: SKILL_BUDGETS_FILE,
      rule: "skill-budget-stale",
      detail: bytes === undefined
        ? `${slug} names no skill: delete its row`
        : `${slug} is ${bytes} bytes, under the ${SKILL_SIZE_CAP}-byte cap: delete its row`,
      line: row.line,
      severity: "warn",
    });
  }
}

function declaredParams(): Map<string, ReadonlySet<string>> {
  return new Map(OPERATIONS.map((o) => [o.name, new Set(Object.keys(o.params))]));
}

function packSurfaces(opts: SkillLintOptions): PackSurfaces {
  return {
    opNames: opts.opNames ?? new Set(OPERATIONS.map((o) => o.name)),
    operatorOnly: opts.operatorOnlyTools ?? OPERATOR_ONLY_TOOLS,
    opParams: opts.opParams ?? declaredParams(),
    table: opts.cliCommands ?? CLI_COMMANDS,
  };
}

/**
 * The checks one routable skill gets on its own: frontmatter contract, tools,
 * commands, flags, tool-call arguments, description size and the ask-before
 * rule. Pack-level checks (size budgets, trigger overlap, companion links)
 * need the pack and are left to `lintSkillpack`.
 */
export function lintSkillText(slug: string, text: string, opts: SkillLintOptions = {}): SkillLintIssue[] {
  const issues: SkillLintIssue[] = [];
  lintSkillFile(slug, text, packSurfaces(opts), issues);
  checkDescriptionSize(slug, text, issues);
  return issues;
}

/**
 * Lint a skill pack directory. Routable skills (`<slug>.md` or
 * `<slug>/SKILL.md`, the layouts listBrainSkillpacks serves) get the full
 * contract check; the shared `_*.md` docs and `conventions/*.md` are served
 * through get_skill as well, so they get the command and tool-call checks.
 */
export function lintSkillpack(skillsDir: string, opts: SkillLintOptions = {}): SkillLintResult {
  const surfaces = packSurfaces(opts);
  if (!existsSync(skillsDir)) {
    throw new Error(`skillpack lint: skills directory not found at ${skillsDir}`);
  }
  const issues: SkillLintIssue[] = [];
  const triggerLines: SkillTriggerLines[] = [];
  const budgets = readBudgets(skillsDir, issues);
  const sizes = new Map<string, number>();
  let skills = 0;
  const names = readdirSync(skillsDir).sort();
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const full = join(skillsDir, name);
    if (name === "conventions") {
      for (const doc of readdirSync(full).sort()) {
        if (!doc.endsWith(".md")) continue;
        const slug = `conventions/${doc}`;
        const text = readText(join(full, doc), slug, issues, skillsDir);
        if (text !== null) checkBody(slug, text, surfaces, issues);
      }
      continue;
    }
    if (name.startsWith("_")) {
      if (!name.endsWith(".md")) continue;
      const text = readText(full, name, issues, skillsDir);
      if (text !== null) checkBody(name, text, surfaces, issues);
      continue;
    }
    let slug: string;
    let file: string;
    if (name.endsWith(".md")) {
      slug = name.slice(0, -3);
      file = full;
    } else {
      slug = name;
      file = join(full, "SKILL.md");
      if (!existsSync(file)) continue;
    }
    skills++;
    const text = readText(file, slug, issues, skillsDir);
    if (text === null) continue;
    const bytes = Buffer.byteLength(text);
    sizes.set(slug, bytes);
    const triggers = lintSkillFile(slug, text, surfaces, issues);
    if (triggers !== null) triggerLines.push(triggers);
    checkSize(slug, bytes, budgets, issues);
    checkDescriptionSize(slug, text, issues);
    if (file === full) continue; // flat layout: no folder, no companions
    checkCompanionLinks(full, slug, "SKILL.md", text, issues);
    // Companions are read on demand, not routed and not loaded whole, so
    // they get the body checks but no frontmatter contract or size budget.
    for (const rel of companionDocs(full)) {
      const docSlug = `${slug}/${rel}`;
      const doc = readText(join(full, rel), docSlug, issues, skillsDir);
      if (doc === null) continue;
      checkBody(docSlug, doc, surfaces, issues);
      checkCompanionLinks(full, docSlug, rel, doc, issues);
    }
  }
  checkTriggerOverlap(triggerLines, issues);
  checkStaleBudgets(budgets, sizes, issues);
  return { ok: !issues.some((i) => i.severity !== "warn"), skills, issues };
}
