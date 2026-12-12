/**
 * What a folder source reads from disk, shared by the server-side sync
 * (folder-source.ts) and the customer-side push (folder-push.ts): which files
 * a folder takes, the walk that lists them, the page slug a file maps to, and
 * the text a file yields. Nothing here touches the database, and nothing here
 * writes to the folder.
 *
 * Matching. Patterns are globs. A pattern without a `/` is matched against
 * one name: for an exclude, every directory and file name on the way down
 * (so `build` drops a whole `build/` tree); for an include, the file's own
 * name. A pattern with a `/` is matched against the path relative to the
 * root, written with `/`. Excluded always: names starting with `.` (dotfiles,
 * `.git`, `.~lock.*#` lock files), `node_modules`, and the temp files office
 * suites and editors leave (`~$*`, `*.tmp`, `*~`). With includes, only files
 * matching one of them are taken.
 *
 * The walk never follows a symbolic link, so a link cannot pull files from
 * outside the root into the brain.
 */
import { createHash } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { looksBinary } from "./binary-guard.ts";
import { documentFormat, extractLimitsFromEnv, extractText, type ExtractFailureCode, type ExtractLimits } from "./file-extract.ts";

export const DEFAULT_EXCLUDES: readonly string[] = ["node_modules", "~$*", "*.tmp", "*~"];

export interface FolderRules {
  include: readonly string[];
  exclude: readonly string[];
}

export interface FolderEntry {
  /** Path under the root, `/`-separated. */
  rel: string;
  abs: string;
  size: number;
  mtimeMs: number;
}

export interface FolderWalk {
  entries: FolderEntry[];
  /** False when a directory below the root could not be read: some files may be missing from `entries`. */
  complete: boolean;
  errors: string[];
}

/** The root itself could not be listed: the share is unmounted, the drive unplugged, or access is denied. */
export class FolderRootUnavailable extends Error {
  constructor(readonly root: string, detail: string) {
    super(`${root} is not readable (${detail})`);
    this.name = "FolderRootUnavailable";
  }
}

/** Split a comma-separated CLI value into trimmed, non-empty globs. */
export function parseGlobList(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw.split(",").map(s => s.trim()).filter(s => s.length > 0);
}

const globCache = new Map<string, InstanceType<typeof Bun.Glob>>();

function glob(pattern: string): InstanceType<typeof Bun.Glob> {
  let g = globCache.get(pattern);
  if (!g) {
    g = new Bun.Glob(pattern);
    globCache.set(pattern, g);
  }
  return g;
}

/** True when a directory or file at `rel` (named `name`) is left out of the walk. */
export function isExcluded(rel: string, name: string, rules: FolderRules): boolean {
  if (name.startsWith(".")) return true;
  for (const p of [...DEFAULT_EXCLUDES, ...rules.exclude]) {
    if (glob(p).match(p.includes("/") ? rel : name)) return true;
  }
  return false;
}

/** True when a file at `rel` passes the includes (no includes: every file does). */
export function isIncluded(rel: string, name: string, rules: FolderRules): boolean {
  if (rules.include.length === 0) return true;
  return rules.include.some(p => glob(p).match(p.includes("/") ? rel : name));
}

/**
 * List the files under `root` the rules take, sorted by path. Throws
 * FolderRootUnavailable when the root cannot be listed; a subdirectory that
 * cannot be read is reported in `errors` and marks the walk incomplete.
 */
export async function walkFolder(root: string, rules: FolderRules): Promise<FolderWalk> {
  try {
    const st = await stat(root);
    if (!st.isDirectory()) throw new FolderRootUnavailable(root, "not a directory");
  } catch (e) {
    if (e instanceof FolderRootUnavailable) throw e;
    throw new FolderRootUnavailable(root, (e as NodeJS.ErrnoException).code ?? "stat failed");
  }
  const walk: FolderWalk = { entries: [], complete: true, errors: [] };
  const pending: string[] = [""];
  while (pending.length > 0) {
    const dirRel = pending.pop()!;
    const dirAbs = dirRel === "" ? root : join(root, dirRel);
    let dirents;
    try {
      dirents = await readdir(dirAbs, { withFileTypes: true });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "readdir failed";
      if (dirRel === "") throw new FolderRootUnavailable(root, code);
      walk.complete = false;
      walk.errors.push(`${dirRel}: ${code}`);
      continue;
    }
    for (const d of dirents) {
      const rel = dirRel === "" ? d.name : `${dirRel}/${d.name}`;
      if (d.isSymbolicLink() || isExcluded(rel, d.name, rules)) continue;
      if (d.isDirectory()) {
        pending.push(rel);
        continue;
      }
      if (!d.isFile() || !isIncluded(rel, d.name, rules)) continue;
      const abs = join(dirAbs, d.name);
      try {
        const st = await stat(abs);
        walk.entries.push({ rel, abs, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) });
      } catch (e) {
        walk.complete = false;
        walk.errors.push(`${rel}: ${(e as NodeJS.ErrnoException).code ?? "stat failed"}`);
      }
    }
  }
  walk.entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return walk;
}

const MAX_SLUG_LEN = 256;

/** `s` without leading and trailing characters from `chars` (a loop: the regex form is quadratic). */
export function trimChars(s: string, chars: string, ends: "both" | "end" = "both"): string {
  let start = 0;
  let end = s.length;
  if (ends === "both") while (start < end && chars.includes(s[start]!)) start++;
  while (end > start && chars.includes(s[end - 1]!)) end--;
  return s.slice(start, end);
}

/** Cut `base` so `<base>-<suffix>` fits a slug, then append the suffix. */
export function slugWithSuffix(base: string, suffix: string): string {
  const room = MAX_SLUG_LEN - suffix.length - 1;
  const cut = base.length > room ? trimChars(base.slice(0, room), "-/", "end") : base;
  return `${cut}-${suffix}`;
}

function shortHash(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex").slice(0, 8);
}

/** One path segment as a slug segment: lowercase letters, marks and digits joined by `-`. */
export function slugSegment(name: string): string {
  const out = name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{Ll}\p{Lm}\p{Lo}\p{M}\p{N}]+/gu, "-");
  const trimmed = trimChars(out, "-");
  return trimmed === "" ? "x" : trimmed;
}

/**
 * The page slug of a file: `folders/<source>/<path, segment by segment>`. The
 * extension stays part of the name, so `a.pdf` and `a.docx` are two pages.
 * Two paths that come out the same (`A b.txt`, `a-b.txt`) are told apart by a
 * hash of the path, added when `taken` says the plain slug belongs to another
 * file; so is a path too long for a slug.
 */
export function folderSlug(sourceId: string, rel: string, taken: (slug: string) => boolean = () => false): string {
  const base = `folders/${sourceId}/${rel.split("/").map(slugSegment).join("/")}`;
  const plain = base.length <= MAX_SLUG_LEN ? base : slugWithSuffix(base, shortHash(rel));
  return taken(plain) ? slugWithSuffix(base, shortHash(rel)) : plain;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export type FileTextResult =
  | { ok: true; text: string; format: string; truncated?: boolean }
  | { ok: false; code: ExtractFailureCode; reason: string };

/** Markdown and plain text are taken as written; everything else goes through extractText. */
const PLAIN_TEXT_EXTENSIONS: ReadonlySet<string> = new Set([".md", ".markdown", ".txt", ".text"]);

/**
 * The text a file yields, or why it yields none. Plain text files are read
 * directly, cut at the extraction character cap like any extracted text; PDF,
 * Office, OpenDocument, RTF, HTML, CSV and other text go through
 * extractText, which never throws and enforces its own caps. `limits`
 * overrides the caps from the environment.
 */
export async function fileText(bytes: Uint8Array, name: string, limits: Partial<ExtractLimits> = {}): Promise<FileTextResult> {
  if (PLAIN_TEXT_EXTENSIONS.has(extname(name).toLowerCase()) && documentFormat(bytes, name) === null && !looksBinary(bytes)) {
    const text = new TextDecoder("utf-8").decode(bytes);
    if (text.trim() === "") return { ok: false, code: "empty", reason: "the file holds no text" };
    const maxChars = limits.maxChars ?? extractLimitsFromEnv().maxChars;
    if (text.length <= maxChars) return { ok: true, text, format: "text" };
    // Never end on half a surrogate pair.
    const cut = /[\uD800-\uDBFF]/.test(text[maxChars - 1] ?? "") ? maxChars - 1 : maxChars;
    return { ok: true, text: text.slice(0, cut), format: "text", truncated: true };
  }
  const r = await extractText(bytes, name, limits);
  return r.ok ? { ok: true, text: r.text, format: r.format, truncated: r.truncated } : { ok: false, code: r.code, reason: r.reason };
}

/** Extraction failures a rescan of the same bytes would repeat; only a timeout may pass next time. */
export function extractFailureIsFinal(code: ExtractFailureCode): boolean {
  return code !== "timeout";
}
