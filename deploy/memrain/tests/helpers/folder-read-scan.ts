/**
 * Folder-rule read scan, per query: every string or template literal under
 * src/ that reads a content table (`FROM pages`, `JOIN entity_facts`, …) and
 * carries no folder-aware predicate of its own is an unguarded read. The
 * ratchet test fails on any unguarded read not in the baseline
 * fixtures/folder_read_ratchet.json, which names each by its file and a hash
 * of its text: a new read, or an edit to a listed one, must bring its
 * predicate or be added deliberately.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export const SRC = join(import.meta.dir, "..", "..", "src");

const CONTENT_TABLES = [
  "pages", "documents", "chunks", "entity_facts", "timeline_events", "links", "synth_takes", "synth_atoms",
  "synth_concept_atoms", "synth_concepts", "synth_contradictions", "synthesis_evidence", "tags", "raw_data",
  "ingest_log", "open_loops", "page_versions", "wanted_links", "chat_messages", "page_aliases", "slug_aliases",
  "entity_mentions",
];

export const CONTENT_READ = new RegExp(`\\b(?:FROM|JOIN)\\s+(?:${CONTENT_TABLES.join("|")})\\b`, "g");

/** A folder-aware predicate inside the query: a builder call or one of the read-time SQL functions. */
export const FOLDER_GUARD = /\b(?:andFolder\w*|folder\w*Where|folderClosed\w*|andMemberLineage|andMemberLinkEnds|andOpenPage|visibilityClause|eligiblePageSql|eligibleFactSql|lineageClosedPageSlugs|closedPageSlugs|fenceOwnerOnlyHits|takeOwnerFilterSql|takePageOpenSql)\(|\bmemrain_(?:slug|ref|chunk|folder_row|fact_folder|event_folder)_denied\b/;

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return tsFiles(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

/**
 * The string and template literals of `code`, outermost only (a template's
 * interpolations, nested templates included, stay part of its text), with
 * comments outside literals skipped.
 */
export function literalsOf(code: string): Array<{ text: string; line: number }> {
  const out: Array<{ text: string; line: number }> = [];
  let i = 0;
  const lineAt = (at: number) => code.slice(0, at).split("\n").length;
  const quoted = (start: number): number => {
    const q = code[start];
    let j = start + 1;
    while (j < code.length && code[j] !== q && code[j] !== "\n") j += code[j] === "\\" ? 2 : 1;
    return j + 1;
  };
  // From the backtick at `start` (a template) or just inside a `${` (an
  // interpolation), the index after the template's closing backtick or the
  // interpolation's closing brace.
  const skip = (start: number, inTemplate: boolean): number => {
    let j = inTemplate ? start + 1 : start;
    let depth = 1;
    while (j < code.length) {
      const c = code[j]!;
      if (inTemplate) {
        if (c === "`") return j + 1;
        if (c === "\\") j += 2;
        else if (c === "$" && code[j + 1] === "{") j = skip(j + 2, false);
        else j++;
      } else if (c === "`") {
        j = skip(j, true);
      } else if (c === "\"" || c === "'") {
        j = quoted(j);
      } else {
        if (c === "{") depth++;
        if (c === "}" && --depth === 0) return j + 1;
        j++;
      }
    }
    return j;
  };
  while (i < code.length) {
    const c = code[i]!;
    if (c === "/" && code[i + 1] === "/") {
      const end = code.indexOf("\n", i);
      i = end === -1 ? code.length : end;
    } else if (c === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end === -1 ? code.length : end + 2;
    } else if (c === "`" || c === "\"" || c === "'") {
      const end = c === "`" ? skip(i, true) : quoted(i);
      out.push({ text: code.slice(i, end), line: lineAt(i) });
      i = end;
    } else {
      i++;
    }
  }
  return out;
}

/** The unguarded content reads of one file, as `<file>#h<hash>` keys (a repeated text gets `~2`, `~3`, …). */
export function unguardedReadsOf(file: string, code: string): Array<{ key: string; line: number }> {
  const seen = new Map<string, number>();
  const out: Array<{ key: string; line: number }> = [];
  for (const { text, line } of literalsOf(code)) {
    if (text.match(CONTENT_READ) === null || FOLDER_GUARD.test(text)) continue;
    const hash = createHash("sha256").update(text.replace(/\s+/g, " ").trim()).digest("hex").slice(0, 12);
    const n = (seen.get(hash) ?? 0) + 1;
    seen.set(hash, n);
    out.push({ key: `${file}#h${hash}${n > 1 ? `~${n}` : ""}`, line });
  }
  return out;
}

/** Every unguarded content read under src/. */
export function unguardedReads(): Array<{ key: string; line: number }> {
  return tsFiles(SRC).sort().flatMap((path) => unguardedReadsOf(relative(SRC, path), readFileSync(path, "utf8")));
}
