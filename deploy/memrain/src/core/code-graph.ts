/**
 * Code call-graph reads over `entity_mentions` — the engine-level core behind
 * the `code_callers` / `code_callees` MCP tools. Deterministic, no LLM.
 *
 * Mirrors the call-graph entity model from commands/code.ts: a symbol's
 * mentions are keyed by `entityId(<type>, <name>)`, where the type is
 * `code-caller` (who calls NAME) or `code-callee` (what the symbol at
 * file:line calls). `code_callees` is two-phase: resolve the innermost
 * code-def covering file:line, then look up that symbol's callees.
 *
 * ponytail: the SQL is duplicated from commands/code.ts rather than shared —
 * runCode is a console-printing CLI with its own exitCode side effects and a
 * dedicated test; lifting it would churn that tested surface for ~25 lines.
 * Unify if a third caller appears.
 */
import type { Engine } from "./engine/interface.ts";
import { storedEntityIds, type EntityType } from "./entities.ts";
import { andSourceScope, isNoGrant, normalizeScope, type SourceScope } from "./source-scope.ts";
import { CODE_SWEEP_JOB_KIND } from "./jobs/kinds.ts";
import { CODE_SWEEP_LOCK_ID, configuredCodeRoots, pathsOverlap, unreadCodeRoots } from "./sweep-code.ts";
import { visibilityClause } from "./visibility.ts";

export interface CodeMention {
  surface_form: string;
  chunk_id: string;
  document_id: string;
  source_path: string;
  /** `chunks.language` of the mentioning chunk. */
  language: string | null;
  /** Symbol kind of the mentioning chunk (function, method, class, ...). */
  kind: string | null;
  start_line: number | null;
  end_line: number | null;
  /** The chunk's first SNIPPET_CHARS characters; present only when asked for. */
  snippet?: string;
}

export interface CodeMentionOptions {
  /**
   * Carry each mention's chunk text as `snippet`. Off by default: a snippet is
   * a raw page body, so only a caller allowed unredacted bodies turns it on.
   */
  snippet?: boolean;
}

/** Characters of chunk text a mention carries — enough to read a signature. */
const SNIPPET_CHARS = 500;

/**
 * Why a code lookup came back empty. `ready` means the index is built and the
 * symbol really is absent; with the other states the answer proves nothing.
 * `unknown`: the last sweep did not finish or could not read a folder, or the
 * check itself failed.
 */
export type CodeIndexState = "not_built" | "indexing" | "no_symbols" | "ready" | "unknown";

export interface CodeIndexReadiness {
  state: CodeIndexState;
  /** `state === "ready"`: the one thing to test before trusting an empty answer. */
  ready: boolean;
  /** Code documents the caller can read, saturating at READINESS_COUNT_CAP + 1. */
  code_documents: number;
  /** Rows of the graph the tool reads, in the caller's scope, same saturation. */
  symbols: number;
  /**
   * The walk tools only: some calls are not tied to their exact definition yet.
   * The state stays what it is, because a walk follows such a call by its name.
   */
  pending_edges?: boolean;
  /** What to do next; absent when `ready` and nothing is waiting. Only a caller without a source scope is told a path. */
  hint?: string;
}

const HINTS: Readonly<Record<Exclude<CodeIndexState, "ready">, string>> = {
  not_built: "No code you can read is indexed. Read the files directly. The person who runs Memrain sets MEMRAIN_CODE_PATHS and runs `memrain reindex --source code`.",
  indexing: "The code index is being read again, or waits for its turn. Ask again in a few minutes, or read the files directly.",
  no_symbols: "Code is indexed, but this tool found no symbols in it. Use `search` for the text, or read the files directly.",
  unknown: "The state of the code index is not known: its last run did not finish or could not read a folder, or the check failed. Read the files directly. `memrain reindex --source code` finishes the run.",
};
const OTHER_LANGUAGE_HINT = "Code is indexed, but none in the language you asked for. Leave the language out, use `search` for the text, or read the files directly.";
const PENDING_EDGES_HINT = "Some calls are not tied to their exact definition yet and are matched by name; the next upkeep round ties them.";

/**
 * Which graph a tool reads: the mention-based tools look up one entity type in
 * `entity_mentions`; `code_blast`/`code_flow` walk `code_edges_symbol`. The two
 * are written by the same indexer but can drift apart (the edges survive a
 * mention wipe), so readiness counts the one the caller actually queried.
 */
export type CodeReadinessGraph = "code-def" | "code-ref" | "code-caller" | "code-callee" | "edges";

// Readiness only needs "zero or not"; the cap keeps the count cheap on a large
// corpus while still giving the caller a rough size.
const READINESS_COUNT_CAP = 10_000;

export interface CodeGraphResult {
  query: { type: EntityType; name: string };
  count: number;
  mentions: CodeMention[];
  /** Present only when `count` is 0. */
  readiness?: CodeIndexReadiness;
}

export interface CodeCalleesResult extends CodeGraphResult {
  /** The code-def symbol resolved at the requested file:line (null = none). */
  resolved_symbol: string | null;
}

/** "<path>:<line>" — line is the LAST numeric segment so a colon in the path
 *  (rare, Windows) doesn't poison the parse. */
export function parsePathLine(
  target: string,
): { file: string; line: number } | null {
  const lastColon = target.lastIndexOf(":");
  if (lastColon < 0) return null;
  const file = target.slice(0, lastColon);
  const lineStr = target.slice(lastColon + 1);
  const line = Number(lineStr);
  if (!Number.isInteger(line) || line < 1) return null;
  if (file.length === 0) return null;
  return { file, line };
}

function clampLimit(limit: number | undefined): number {
  return typeof limit === "number" && limit >= 1 && limit <= 1000
    ? Math.floor(limit)
    : 200;
}


const NOT_BUILT: CodeIndexReadiness = { state: "not_built", ready: false, code_documents: 0, symbols: 0, hint: HINTS.not_built };

/**
 * How far the code index is built for the caller, counted over the graph
 * `graph` names and over the documents the caller can read, folder rules
 * included. A caller granted nothing gets `not_built` without a query, so it
 * learns nothing about other tenants' code. A check that fails is `unknown`.
 * With `lang` only what is indexed in that language counts.
 */
export async function codeIndexReadiness(
  engine: Engine,
  sourceIds?: SourceScope,
  graph: CodeReadinessGraph = "code-def",
  lang?: string | null,
): Promise<CodeIndexReadiness> {
  if (isNoGrant(sourceIds)) return NOT_BUILT;
  try {
    return await readinessOf(engine, sourceIds, graph, lang || null);
  } catch (e) {
    console.warn("[code] readiness check failed:", e instanceof Error ? e.message : e);
    return { state: "unknown", ready: false, code_documents: 0, symbols: 0, hint: HINTS.unknown };
  }
}

async function readinessOf(engine: Engine, sourceIds: SourceScope, graph: CodeReadinessGraph, lang: string | null): Promise<CodeIndexReadiness> {
  const params: unknown[] = [READINESS_COUNT_CAP + 1];
  const docScope = andSourceScope("d.source_id", sourceIds, params);
  let inLang = "";
  if (lang !== null) {
    params.push(lang);
    inLang = ` AND c.language = $${params.length}`;
  }
  let symbolsSql: string;
  let pendingCol = "";
  if (graph === "edges") {
    // The walk filters on the edge's own source_id, so readiness does too.
    const edgeScope = andSourceScope("e.source_id", sourceIds, params);
    symbolsSql = `SELECT 1 FROM code_edges_symbol e
             JOIN chunks c ON c.id = e.from_chunk_id
             JOIN documents d ON d.id = c.document_id
            WHERE ${visibilityClause("d")}${edgeScope}${inLang}`;
    pendingCol = `,
       EXISTS (SELECT 1 FROM chunks c
                 JOIN documents d ON d.id = c.document_id
                WHERE c.symbol_name_qualified IS NOT NULL AND c.edges_backfilled_at IS NULL
                  AND ${visibilityClause("d")}${docScope}) AS pending_edges`;
  } else {
    // Driven from entities(type, name)'s unique index, then the mention index —
    // the same rows mentionsFor reads by entity_id.
    params.push(graph);
    symbolsSql = `SELECT 1 FROM entities e
             JOIN entity_mentions em ON em.entity_id = e.id
             JOIN chunks c ON c.id = em.chunk_id
             JOIN documents d ON d.id = c.document_id
            WHERE e.type = $${params.length} AND ${visibilityClause("d")}${docScope}${inLang}`;
  }
  const docs = `SELECT 1 FROM documents d WHERE d.frontmatter->>'kind' = 'code' AND ${visibilityClause("d")}${docScope}`;
  const r = await engine.query<{ code_documents: number | string; symbols: number | string; other_language: boolean; pending_edges?: boolean }>(
    `SELECT
       (SELECT count(*) FROM (
          ${docs}${inLang.replace("c.language", "d.frontmatter->>'language'")}
           LIMIT $1) docs) AS code_documents,
       ${inLang === "" ? "false" : `EXISTS (${docs})`} AS other_language,
       (SELECT count(*) FROM (
          ${symbolsSql}
           LIMIT $1) syms) AS symbols${pendingCol}`,
    params,
  );
  const code_documents = Number(r.rows[0]?.code_documents ?? 0);
  const symbols = Number(r.rows[0]?.symbols ?? 0);
  const sweep = await sweepStateFor(engine, sourceIds);
  const otherLanguage = code_documents === 0 && r.rows[0]?.other_language === true;
  const state = sweep?.state
    ?? (otherLanguage ? "no_symbols" : code_documents === 0 ? "not_built" : symbols === 0 ? "no_symbols" : "ready");
  const pending = graph === "edges" ? r.rows[0]?.pending_edges === true : undefined;
  const hint = sweep?.hint ?? (sweep === null && otherLanguage ? OTHER_LANGUAGE_HINT
    : state !== "ready" ? HINTS[state] : pending ? PENDING_EDGES_HINT : undefined);
  return {
    state, ready: state === "ready", code_documents, symbols,
    ...(pending === undefined ? {} : { pending_edges: pending }),
    ...(hint === undefined ? {} : { hint }),
  };
}

/**
 * What the sweep says about the caller's answer, read from the database, so it
 * holds across a restart and for a sweep in another process: `indexing` while
 * one runs or its job waits, `unknown` when the job ended without finishing,
 * lost its worker or could not read a root, null when the counts decide. It only
 * makes an answer untrustworthy when a configured root overlaps a source of the
 * caller; the operator sees every sweep, and alone is told the folder.
 */
async function sweepStateFor(engine: Engine, sourceIds: SourceScope): Promise<{ state: "indexing" | "unknown"; hint?: string } | null> {
  const r = await engine.query<{ sweeping: boolean; queued: boolean; unfinished: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM cycle_locks WHERE id = $1 AND ttl_expires_at > NOW()) AS sweeping,
            EXISTS (SELECT 1 FROM jobs WHERE kind = $2 AND (status = 'pending' OR (status = 'running' AND lock_until > NOW()))) AS queued,
            EXISTS (SELECT 1 FROM jobs WHERE id = $2 AND kind = $2 AND (status IN ('failed', 'cancelled') OR (status = 'running' AND COALESCE(lock_until, NOW()) <= NOW()))) AS unfinished`,
    [CODE_SWEEP_LOCK_ID, CODE_SWEEP_JOB_KIND],
  );
  const row = r.rows[0];
  const roots = configuredCodeRoots();
  const sources = normalizeScope(sourceIds);
  // A root no sweep has met yet is only waited for while one is due.
  const unread = row?.sweeping ? [] : (await unreadCodeRoots(engine)).filter((u) => !(u.never && row?.queued));
  // A job left behind by an install that reads no code any more says nothing.
  const state = row?.sweeping || (row?.queued && roots.length > 0) ? "indexing"
    : row?.unfinished && roots.length > 0 ? "unknown" : null;
  if (sources === undefined) {
    const [first] = unread;
    if (first === undefined) return state === null ? null : { state };
    const more = unread.length > 1 ? ` (and ${unread.length - 1} more)` : "";
    return { state: "unknown", hint: `The last sweep could not read the code folder '${first.root}'${more}: ${first.why}. Mount it or take it out of MEMRAIN_CODE_PATHS, then run \`memrain reindex --source code\`. Until then read its files directly.` };
  }
  if (state === null && unread.length === 0) return null;
  const own = await engine.query<{ path_prefix: string | null }>(
    "SELECT path_prefix FROM sources WHERE id = ANY($1::text[])",
    [sources],
  );
  const touches = (paths: readonly string[]): boolean =>
    own.rows.some(({ path_prefix: p }) => typeof p === "string" && p.length > 0 && paths.some((root) => pathsOverlap(root, p)));
  if (touches(unread.map((u) => u.root))) return { state: "unknown" };
  return state !== null && touches(roots) ? { state } : null;
}

async function withReadiness<T extends CodeGraphResult>(
  engine: Engine,
  result: T,
  graph: CodeReadinessGraph,
  sourceIds?: string[],
  lang?: string,
): Promise<T> {
  if (result.count > 0) return result;
  return { ...result, readiness: await codeIndexReadiness(engine, sourceIds, graph, lang) };
}

interface MentionFilter {
  /** Only mentions from chunks of this language. */
  lang?: string;
  /** Only mentions from the chunk defining this qualified symbol. */
  symbolQualified?: string;
  snippet?: boolean;
}

async function mentionsFor(
  engine: Engine,
  type: "code-def" | "code-ref" | "code-caller" | "code-callee",
  name: string,
  limit: number,
  sourceIds?: string[],
  filter: MentionFilter = {},
): Promise<CodeGraphResult> {
  const [eid] = await storedEntityIds(engine, [{ type, name }]);
  const params: unknown[] = [eid, limit];
  // Scope on the joined documents.source_id. NULL (unclassified) rows are
  // excluded fail-closed: a tenant never sees an unclassified legacy mention.
  const sources = normalizeScope(sourceIds);
  let sourceFilter = "";
  if (sources) {
    params.push(sources);
    sourceFilter = ` AND d.source_id = ANY($${params.length}::text[])`;
  }
  if (filter.lang) {
    params.push(filter.lang);
    sourceFilter += ` AND c.language = $${params.length}`;
  }
  if (filter.symbolQualified) {
    params.push(filter.symbolQualified);
    sourceFilter += ` AND c.symbol_name_qualified = $${params.length}`;
  }
  let snippetCol = "";
  if (filter.snippet) {
    params.push(SNIPPET_CHARS);
    snippetCol = `, left(c.content, $${params.length}) AS snippet`;
  }
  const r = await engine.query<CodeMention>(
    `SELECT em.surface_form, em.chunk_id, c.document_id, d.source_path,
            c.language, c.symbol_type AS kind, c.start_line, c.end_line${snippetCol}
       FROM entity_mentions em
       JOIN chunks c ON c.id = em.chunk_id
       JOIN documents d ON d.id = c.document_id
      WHERE em.entity_id = $1 AND ${visibilityClause("d")}${sourceFilter}
      ORDER BY d.source_path, c.start_line NULLS FIRST
      LIMIT $2`,
    params,
  );
  return withReadiness(
    engine,
    { query: { type, name }, count: r.rows.length, mentions: r.rows },
    type,
    sourceIds,
    filter.lang,
  );
}

/** Who calls `name` — the `code-caller` mentions for a symbol. */
export async function codeCallers(
  engine: Engine,
  name: string,
  limit?: number,
  sourceIds?: string[],
  lang?: string,
  options: CodeMentionOptions = {},
): Promise<CodeGraphResult> {
  return mentionsFor(engine, "code-caller", name, clampLimit(limit), sourceIds, {
    lang,
    snippet: options.snippet,
  });
}

/** Where `name` is defined — the `code-def` mentions for a symbol (by bare
 *  name). Complements `resolveSymbolAt` (file:line → def) with def-by-name. */
export async function codeDefs(
  engine: Engine,
  name: string,
  limit?: number,
  sourceIds?: string[],
  lang?: string,
  options: CodeMentionOptions = {},
): Promise<CodeGraphResult> {
  return mentionsFor(engine, "code-def", name, clampLimit(limit), sourceIds, {
    lang,
    snippet: options.snippet,
  });
}

/** All references to `name` — the `code-ref` mentions (imports, type uses,
 *  non-call references). Complements `codeCallers` for proof-grade tracing. */
export async function codeRefs(
  engine: Engine,
  name: string,
  limit?: number,
  sourceIds?: string[],
  lang?: string,
  options: CodeMentionOptions = {},
): Promise<CodeGraphResult> {
  return mentionsFor(engine, "code-ref", name, clampLimit(limit), sourceIds, {
    lang,
    snippet: options.snippet,
  });
}

/** Resolve the innermost-enclosing code-def symbol covering file:line. */
export async function resolveSymbolAt(
  engine: Engine,
  file: string,
  line: number,
  sourceIds?: string[],
): Promise<string | null> {
  const params: unknown[] = [file, line];
  const sources = normalizeScope(sourceIds);
  let sourceFilter = "";
  if (sources) {
    params.push(sources);
    sourceFilter = ` AND d.source_id = ANY($${params.length}::text[])`;
  }
  const r = await engine.query<{ name: string }>(
    `SELECT e.name
       FROM chunks c
       JOIN documents d ON d.id = c.document_id
       JOIN entity_mentions em ON em.chunk_id = c.id
       JOIN entities e ON e.id = em.entity_id
      WHERE d.source_path = $1
        AND ${visibilityClause("d")}
        AND $2 BETWEEN c.start_line AND c.end_line
        AND e.type = 'code-def'${sourceFilter}
      ORDER BY (c.end_line - c.start_line) ASC
      LIMIT 1`,
    params,
  );
  return r.rows[0]?.name ?? null;
}

/**
 * What a symbol calls — the `code-callee` mentions. `target` is `<path>:<line>`
 * (the innermost symbol covering that line) or a symbol name, bare or
 * qualified (`Repo::save` narrows to that definition's own call sites).
 */
export async function codeCallees(
  engine: Engine,
  target: string,
  limit?: number,
  sourceIds?: string[],
  lang?: string,
  options: CodeMentionOptions = {},
): Promise<CodeCalleesResult> {
  const parsed = parsePathLine(target);
  if (!parsed) {
    const name = target.trim();
    if (name.length === 0 || /\s/.test(name)) {
      throw new Error(
        `code_callees: invalid target '${target}' — expected '<path>:<line>' or a symbol name`,
      );
    }
    // code-callee mentions are keyed by the bare symbol name.
    const bare = name.split("::").pop()!;
    const res = await mentionsFor(engine, "code-callee", bare, clampLimit(limit), sourceIds, {
      lang,
      snippet: options.snippet,
      ...(name.includes("::") ? { symbolQualified: name } : {}),
    });
    return { ...res, query: { type: "code-callee", name }, resolved_symbol: name };
  }
  const sym = await resolveSymbolAt(engine, parsed.file, parsed.line, sourceIds);
  if (!sym) {
    return withReadiness(
      engine,
      {
        query: { type: "code-callee", name: target },
        count: 0,
        mentions: [],
        resolved_symbol: null,
      },
      "code-def",
      sourceIds,
    );
  }
  const res = await mentionsFor(engine, "code-callee", sym, clampLimit(limit), sourceIds, {
    lang,
    snippet: options.snippet,
  });
  return { ...res, resolved_symbol: sym };
}
