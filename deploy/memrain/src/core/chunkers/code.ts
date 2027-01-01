/**
 * Code chunker — splits a source file into one chunk per top-level
 * symbol (function / class / method / arrow-const). Returns lightweight
 * `Symbol` records the indexer can hand to `core/code-entities.ts` for
 * call-graph extraction.
 *
 * Design notes:
 *   - One pass per file. Walk the AST iteratively (no recursion) so we
 *     can break early on large generated files without a stack hit.
 *   - "Top-level symbol" includes:
 *       * function declarations + `export` wrappers around them
 *       * arrow functions assigned to top-level `const/let`
 *       * class declarations (and one chunk per method inside them)
 *       * Python `def` / `async def` / `class` (including methods)
 *   - Nothing is indexed twice. A class-like symbol is a scope: its members
 *     (methods, nested classes) get their own chunks, and the class chunk
 *     keeps only the text outside them (declaration, fields, an empty line
 *     where each member was, so call-site line numbers still hold) plus a
 *     member list. A function, method or arrow is a leaf: a helper nested in
 *     it stays in its body and is not a chunk of its own.
 *   - On parse error (`tree.rootNode.hasError`) we still return what we
 *     could extract — partial coverage beats zero coverage. Sweep
 *     escalates parse errors to a per-file warning.
 */
import { getParser, isJsFamily, withParsedTree, type CodeLanguage } from "./parsers.ts";

/**
 * Code chunker version (migration 052). Stamped onto `documents.chunker_version`
 * for code documents. BUMP THIS whenever the symbol-splitting logic changes in a
 * way that should re-chunk the existing code corpus. Independent of
 * MARKDOWN_CHUNKER_VERSION — the stale check branches on document kind. Starts at
 * 1 (the grandfather DEFAULT).
 *
 * Module symbols capture calls outside named declarations. Their bodies mask
 * declarations already indexed separately, preserving call-site line numbers.
 * Class chunks mask their members the same way, and symbols nested in a
 * function are part of its chunk.
 */
export const CODE_CHUNKER_VERSION = 5;
import type { Node as TSNode } from "web-tree-sitter";

export type SymbolKind =
  | "function"
  | "class"
  | "method"
  | "arrow"
  | "const"
  | "module"
  | "module-import";

export interface CodeSymbol {
  /** Bare identifier name. Lowercased copy lives in entityId(). */
  name: string;
  kind: SymbolKind;
  /** Source slice covering the entire symbol (signature + body). */
  body: string;
  /** 1-based start line in the file. */
  startLine: number;
  /** 1-based end line in the file. */
  endLine: number;
  /** Innermost enclosing function/method/class name; `null` at top level. */
  enclosing: string | null;
  /**
   * Full enclosing scope chain, outermost-first — e.g. a method inside
   * `outer() { class Inner { … } }` carries `["outer", "Inner"]`. Empty at
   * top level. `enclosing` is the last element (or null). Persisted to
   * `chunks.parent_symbol_path` (TEXT[]); keeps the nested-class ancestors
   * that the scalar form dropped.
   */
  parentSymbolPath: string[];
  /**
   * Extracted documentation comment for this symbol — JSDoc/`//` block
   * immediately above it (JS/TS) or the leading docstring (Python). `null`
   * when the symbol has none. Persisted to `chunks.doc_comment` and weighted
   * 'A' in the chunk FTS (migration 032), so a query that uses the prose
   * vocabulary of a function's doc — not its identifier — still ranks the
   * function's chunk above incidental body mentions.
   */
  docComment: string | null;
}

/** Upper bound on a captured doc comment — keeps the FTS weight-'A' segment
 * bounded so a long docstring/JSDoc can't dominate ranking or bloat a row. */
const DOC_COMMENT_MAX = 2000;

function clipDocComment(s: string): string | null {
  const t = s.trim();
  if (t.length === 0) return null;
  return t.length > DOC_COMMENT_MAX ? t.slice(0, DOC_COMMENT_MAX) : t;
}

/**
 * JS/TS doc comment = the contiguous run of `comment` nodes immediately above
 * the symbol's statement (climbing past an `export` wrapper and any leading
 * decorators). "Immediately" means no more than one blank line between the
 * comment and what it documents, so a file-level license header separated by
 * imports/blank lines is not mistaken for a symbol's doc. A TRAILING comment on
 * the previous statement's line (`const x = 1; // note`) is rejected — it
 * documents `x`, not the symbol below it.
 */
function jsPrecedingComment(node: TSNode): string | null {
  const parts = jsLeadingRun(node).comments;
  return parts.length > 0 ? clipDocComment(parts.join("\n")) : null;
}

/**
 * The decorators and doc comment run above a JS/TS symbol: where that run
 * starts in the source, and the comment texts in order.
 */
function jsLeadingRun(node: TSNode): { startIndex: number; comments: string[] } {
  let stmt: TSNode = node;
  while (stmt.parent && stmt.parent.type === "export_statement") {
    stmt = stmt.parent;
  }
  let startIndex = stmt.startIndex;
  let adjacentRow = stmt.startPosition.row;
  let sib = stmt.previousNamedSibling;
  // Skip leading decorators (a decorated method's previous sibling is the
  // `decorator`, with the doc comment above it). Track the row so adjacency is
  // measured against the decorator, not the symbol below it.
  while (sib && sib.type === "decorator") {
    startIndex = sib.startIndex;
    adjacentRow = sib.startPosition.row;
    sib = sib.previousNamedSibling;
  }
  const comments: string[] = [];
  while (sib && sib.type === "comment" && adjacentRow - sib.endPosition.row <= 1) {
    const prev = sib.previousNamedSibling;
    // A comment sharing its start line with the end of a preceding node is a
    // trailing comment (code on the same line) — it documents that node, not
    // ours. Stop here.
    if (prev && prev.endPosition.row === sib.startPosition.row) break;
    comments.unshift(sib.text);
    startIndex = sib.startIndex;
    adjacentRow = sib.startPosition.row;
    sib = prev;
  }
  return { startIndex, comments };
}

/**
 * Where a symbol's own text starts: its decorators are part of it
 * (`@router.get("/users")` is the route, and its call belongs to the
 * function). A Python decorated definition starts at its wrapper; a JS/TS
 * class member at the decorators above it. Returns the offset and its row.
 */
function symbolStart(node: TSNode, lang: CodeLanguage): { index: number; row: number } {
  if (lang === "python") {
    const at = node.parent?.type === "decorated_definition" ? node.parent : node;
    return { index: at.startIndex, row: at.startPosition.row };
  }
  let at: TSNode = node;
  if (isJsFamily(lang)) {
    let sib = node.previousNamedSibling;
    while (sib && sib.type === "decorator") {
      at = sib;
      sib = sib.previousNamedSibling;
    }
  }
  return { index: at.startIndex, row: at.startPosition.row };
}

/**
 * Where a class member's text starts once its decorators and doc comment are
 * counted in: the member chunk carries all three (its doc comment in
 * `docComment`), so the class chunk leaves them out too.
 */
function memberStart(node: TSNode, lang: CodeLanguage): number {
  if (lang === "python") {
    return node.parent?.type === "decorated_definition" ? node.parent.startIndex : node.startIndex;
  }
  if (isJsFamily(lang)) return jsLeadingRun(node).startIndex;
  return node.startIndex;
}

/** The line-comment marker of a language, for the member list a class chunk ends with. */
function lineComment(lang: CodeLanguage): string {
  if (lang === "python" || lang === "bash") return "#";
  if (lang === "sql") return "--";
  return "//";
}

interface MemberRange {
  start: number;
  end: number;
  name: string;
}

/** Most member names a class chunk lists. */
const MEMBER_LIST_MAX = 20;

/**
 * A class's own text: its source with each member's text blanked out (line
 * breaks kept, so every line of what remains keeps its line number), and the
 * member list as a comment on its last line, so the text still spans exactly
 * the class's lines.
 */
function scopeText(source: string, start: number, end: number, members: readonly MemberRange[], lang: CodeLanguage): string {
  let text = "";
  let at = start;
  for (const m of [...members].sort((a, b) => a.start - b.start)) {
    const from = Math.max(m.start, at);
    if (from >= m.end) continue;
    text += source.slice(at, from) + source.slice(from, m.end).replace(/[^\r\n]/g, "");
    at = m.end;
  }
  text += source.slice(at, end);
  const names = members.map((m) => m.name).slice(0, MEMBER_LIST_MAX).join(", ");
  const lastLine = text.slice(text.lastIndexOf("\n") + 1);
  return `${text}${lastLine.trim().length > 0 ? " " : ""}${lineComment(lang)} Members: ${names}`;
}

/** Strip Python string quoting (prefixes r/b/f/u + ' '' ''' " "" """). */
function stripPyStringQuotes(raw: string): string {
  const noPrefix = raw.replace(/^[rbuf]{0,3}/i, "");
  const m = noPrefix.match(/^('''|"""|'|")([\s\S]*?)\1$/);
  return m ? m[2]! : noPrefix;
}

/**
 * Python doc comment = the leading docstring: a string expression that is the
 * first statement in the symbol's body block.
 */
function pythonDocstring(node: TSNode): string | null {
  const body = node.childForFieldName("body");
  if (!body) return null;
  const first = body.namedChild(0);
  if (!first) return null;
  let str: TSNode | null = null;
  if (first.type === "expression_statement") {
    const inner = first.namedChild(0);
    if (inner && inner.type === "string") str = inner;
  } else if (first.type === "string") {
    str = first;
  }
  if (!str) return null;
  // Reject an f-string (a `string` containing an `interpolation` child) — Python
  // does not treat it as `__doc__`, so it is not a docstring.
  for (let i = 0; i < str.namedChildCount; i++) {
    if (str.namedChild(i)?.type === "interpolation") return null;
  }
  // Prefer the grammar's `string_content` segment(s); fall back to a quote strip.
  const contents: string[] = [];
  for (let i = 0; i < str.namedChildCount; i++) {
    const c = str.namedChild(i);
    if (c && c.type === "string_content") contents.push(c.text);
  }
  const text = contents.length > 0 ? contents.join("") : stripPyStringQuotes(str.text);
  return clipDocComment(text);
}

/** Dispatch doc-comment extraction by language. NULL-safe on any miss. */
function extractDocComment(node: TSNode, lang: CodeLanguage): string | null {
  if (lang === "python") return pythonDocstring(node);
  return jsPrecedingComment(node);
}

export interface FileLevelImport {
  /** Imported identifier (`foo` from `import { foo } from …`). */
  name: string;
  /** 1-based line where the import appears. */
  line: number;
}

export interface CodeChunked {
  /** Empty placeholder — kept symmetric with `ChunkedDocument`. */
  frontmatter: Record<string, unknown>;
  /** Conventional title for code files = the basename. */
  title: string | null;
  /** Symbols in document order. */
  symbols: CodeSymbol[];
  /** Imports parsed at file scope — they live outside any symbol body. */
  fileImports: FileLevelImport[];
  /** True if tree-sitter reported syntax errors anywhere in the tree. */
  hasParseError: boolean;
}

/**
 * Tree-sitter node types that correspond to a "symbol" we want to chunk.
 * Per language. The keys are tree-sitter grammar node-type strings.
 */
const SYMBOL_NODE_TYPES: Record<CodeLanguage, ReadonlyMap<string, SymbolKind>> = {
  typescript: new Map<string, SymbolKind>([
    ["function_declaration", "function"],
    ["function_signature", "function"],
    ["generator_function_declaration", "function"],
    ["class_declaration", "class"],
    ["abstract_class_declaration", "class"],
    ["method_definition", "method"],
    ["interface_declaration", "class"],
    ["type_alias_declaration", "const"],
    ["enum_declaration", "class"],
  ]),
  tsx: new Map<string, SymbolKind>([
    ["function_declaration", "function"],
    ["function_signature", "function"],
    ["generator_function_declaration", "function"],
    ["class_declaration", "class"],
    ["abstract_class_declaration", "class"],
    ["method_definition", "method"],
    ["interface_declaration", "class"],
    ["type_alias_declaration", "const"],
    ["enum_declaration", "class"],
  ]),
  javascript: new Map<string, SymbolKind>([
    ["function_declaration", "function"],
    ["generator_function_declaration", "function"],
    ["class_declaration", "class"],
    ["method_definition", "method"],
  ]),
  python: new Map<string, SymbolKind>([
    ["function_definition", "function"],
    ["class_definition", "class"],
    // Decorated definitions wrap a function_definition / class_definition;
    // we visit children and pick up the inner node.
  ]),
  bash: new Map<string, SymbolKind>([
    // `foo() { … }` and `function foo { … }` both parse to function_definition
    // with a `name` field. A file-level `VAR=…` (variable_assignment) is left
    // out on purpose — it is a config line, not a symbol worth its own chunk.
    ["function_definition", "function"],
  ]),
  go: new Map<string, SymbolKind>([
    ["function_declaration", "function"],
    ["method_declaration", "method"],
    // `type Foo struct/interface { … }` parses to a type_declaration wrapping
    // one type_spec per name; the type_spec carries the `name` field, so we key
    // on it directly (also covers grouped `type ( A …; B … )`).
    ["type_spec", "class"],
  ]),
  // SQL has no fixed node→kind map: every top-level node is a `statement`
  // wrapping the real DDL child, so kind + name are derived per-statement in
  // visitSymbols (sqlSymbolFromStatement). Kept empty to satisfy the record.
  sql: new Map<string, SymbolKind>([]),
};

/**
 * SQL symbol extractor for the DerekStride grammar: a top-level `statement`
 * wraps a single DDL/DML child whose type is the real kind (create_table,
 * create_function, …). We chunk DDL *definitions* only — a table/view/function
 * is a durable schema symbol worth `code-def`; a bare SELECT/INSERT is not.
 * The target name is the first identifier / object_reference child (for
 * create_index that is the index name, ahead of the ON-table reference).
 */
function sqlSymbolFromStatement(
  stmt: TSNode,
): { name: string; kind: SymbolKind } | null {
  const inner = stmt.namedChild(0);
  if (!inner) return null;
  const t = inner.type;
  let kind: SymbolKind | null = null;
  if (/function|procedure|trigger/.test(t)) kind = "function";
  else if (t.includes("index")) kind = "const";
  else if (/^create_(?:table|view|type|schema|database|sequence|materialized)/.test(t)) {
    kind = "class";
  }
  if (!kind) return null;
  for (let i = 0; i < inner.namedChildCount; i++) {
    const c = inner.namedChild(i);
    if (!c) continue;
    if (
      c.type === "object_reference" ||
      c.type === "identifier" ||
      c.type.endsWith("_identifier")
    ) {
      const nm = (c.childForFieldName("name")?.text ?? c.text).trim();
      if (nm) return { name: nm, kind };
    }
  }
  return null;
}

/**
 * Extract a name from a symbol-bearing node. Tree-sitter uses different
 * field names per language; this normalizes them.
 */
function symbolName(node: TSNode, lang: CodeLanguage): string | null {
  // function_declaration / class_declaration / method_definition all expose
  // a `name` field in TS and Python grammars.
  const named = node.childForFieldName("name");
  if (named) return named.text;
  // type_alias_declaration uses the unique TS field name as well.
  if (isJsFamily(lang)) {
    // Some node types (e.g. variable_declarator inside a const) need
    // a different field. We fall back to the first identifier child.
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child && child.type === "identifier") return child.text;
    }
  }
  return null;
}

/**
 * Recognize an arrow-function-assigned-to-const pattern like:
 *   const foo = (x: number) => x + 1;
 * Returns the bound name + arrow node, or null if not that shape.
 */
function arrowBindingFromLexicalDecl(node: TSNode): { name: string; arrow: TSNode } | null {
  if (node.type !== "lexical_declaration" && node.type !== "variable_declaration") {
    return null;
  }
  for (let i = 0; i < node.namedChildCount; i++) {
    const declarator = node.namedChild(i);
    if (!declarator || declarator.type !== "variable_declarator") continue;
    const nameNode = declarator.childForFieldName("name");
    const valueNode = declarator.childForFieldName("value");
    if (!nameNode || !valueNode) continue;
    if (
      valueNode.type === "arrow_function" ||
      valueNode.type === "function_expression" ||
      valueNode.type === "function"
    ) {
      return { name: nameNode.text, arrow: valueNode };
    }
  }
  return null;
}

const isFunctionValue = (node: TSNode | null): boolean =>
  node?.type === "arrow_function" || node?.type === "function_expression" || node?.type === "function";

/** `const a = () => …, b = () => …`: more than one function in a single declaration. */
function declaresFunctions(node: TSNode): boolean {
  if (node.type !== "lexical_declaration" && node.type !== "variable_declaration") return false;
  return node.namedChildren.filter((d) => d?.type === "variable_declarator" && isFunctionValue(d.childForFieldName("value"))).length > 1;
}

/**
 * A function named by what it is assigned to. In JavaScript also by a property
 * (`exports.load = function () {}`, `Shop.prototype.open = …`): a CommonJS file
 * defines most of its names that way. Each function of one declaration is its
 * own symbol there, and `module.exports = function read() {}` keeps its name.
 * TypeScript leaves those in the module chunk, or in the declaration's first
 * function; reading them there too would split the stored corpus again.
 */
function functionBinding(node: TSNode, lang: CodeLanguage): { name: string; arrow: TSNode } | null {
  if (!isJsFamily(lang)) return null;
  if (lang === "javascript") {
    if (declaresFunctions(node)) return null; // each of its declarators is met by itself
    if (node.type === "variable_declarator" && node.parent && declaresFunctions(node.parent)) {
      const [id, fn] = [node.childForFieldName("name"), node.childForFieldName("value")];
      return id && fn && isFunctionValue(fn) ? { name: id.text, arrow: fn } : null;
    }
  }
  const assign = lang === "javascript" && node.type === "expression_statement" ? node.namedChild(0) : null;
  if (assign?.type !== "assignment_expression") return arrowBindingFromLexicalDecl(node);
  const left = assign.childForFieldName("left");
  const value = assign.childForFieldName("right");
  if (!left || !value || !isFunctionValue(value)) return null;
  const own = left.text === "module.exports" ? value.childForFieldName("name")?.text : undefined;
  const name = own ?? left.childForFieldName("property")?.text;
  return name ? { name, arrow: value } : null;
}

/**
 * Walk the AST iteratively (DFS via stack) and emit one CodeSymbol per
 * matching node that is not inside a function-like symbol. Tracks the
 * enclosing class chain so each emitted symbol records its parents, and each
 * class's members so the class chunk can leave their text out.
 */
function visitSymbols(
  root: TSNode,
  lang: CodeLanguage,
  source: string,
): CodeSymbol[] {
  const symbolTypes = SYMBOL_NODE_TYPES[lang];
  type Scope = { symbol: CodeSymbol; start: number; end: number; members: MemberRange[] };
  type Frame = { node: TSNode; enclosingPath: string[]; owner: Scope | null };
  const stack: Frame[] = [{ node: root, enclosingPath: [], owner: null }];
  const symbols: CodeSymbol[] = [];
  const scopes: Scope[] = [];

  while (stack.length > 0) {
    const frame = stack.pop();
    if (!frame) break;
    const { node, enclosingPath, owner } = frame;

    let emittedName: string | null = null;
    let emittedKind: SymbolKind | null = null;
    let bodyNode: TSNode = node;

    // Plain matches (function_declaration, class_declaration, etc.)
    const kindMatch = symbolTypes.get(node.type);
    if (kindMatch) {
      const name = symbolName(node, lang);
      if (name) {
        emittedName = name;
        emittedKind = kindMatch;
      }
    }

    // const foo = () => { ... } pattern (TS and JS only).
    if (!emittedName) {
      const binding = functionBinding(node, lang);
      if (binding) {
        emittedName = binding.name;
        emittedKind = "arrow";
        bodyNode = node; // keep the whole `const foo = …` in the chunk body
      }
    }

    // SQL: the `statement` wrapper carries no name/kind of its own — both live
    // in its inner DDL child. Keep the whole statement as the chunk body.
    if (!emittedName && lang === "sql" && node.type === "statement") {
      const sqlSym = sqlSymbolFromStatement(node);
      if (sqlSym) {
        emittedName = sqlSym.name;
        emittedKind = sqlSym.kind;
        bodyNode = node;
      }
    }

    let nextOwner = owner;
    if (emittedName && emittedKind) {
      const start = symbolStart(bodyNode, lang);
      const symbol: CodeSymbol = {
        name: emittedName,
        kind: emittedKind,
        body: source.slice(start.index, bodyNode.endIndex),
        // tree-sitter rows are 0-based; convert to 1-based for SQL.
        startLine: start.row + 1,
        endLine: bodyNode.endPosition.row + 1,
        enclosing:
          enclosingPath.length > 0
            ? enclosingPath[enclosingPath.length - 1]!
            : null,
        parentSymbolPath: [...enclosingPath],
        docComment: extractDocComment(bodyNode, lang),
      };
      symbols.push(symbol);
      owner?.members.push({ start: memberStart(bodyNode, lang), end: bodyNode.endIndex, name: emittedName });
      // A function-like symbol is a leaf: whatever is nested in it stays in its body.
      if (emittedKind !== "class") continue;
      const scope: Scope = { symbol, start: start.index, end: bodyNode.endIndex, members: [] };
      scopes.push(scope);
      nextOwner = scope;
    }

    // Push children in reverse so document order pops first. A named symbol
    // extends the scope chain for everything beneath it.
    const childCount = node.namedChildCount;
    const nextPath = emittedName
      ? [...enclosingPath, emittedName]
      : enclosingPath;
    for (let i = childCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (child) stack.push({ node: child, enclosingPath: nextPath, owner: nextOwner });
    }
  }

  for (const scope of scopes) {
    if (scope.members.length === 0) continue;
    scope.symbol.body = scopeText(source, scope.start, scope.end, scope.members, lang);
  }
  return symbols;
}

const IMPORT_NODE_TYPES_PER_LANG: Record<CodeLanguage, ReadonlySet<string>> = {
  typescript: new Set(["import_statement"]),
  tsx: new Set(["import_statement"]),
  javascript: new Set(["import_statement"]),
  python: new Set(["import_statement", "import_from_statement"]),
  // bash `source`/`.` and Go/SQL imports are path strings, not identifier
  // graphs — nothing useful to hang a file-level import entity on.
  bash: new Set<string>(),
  go: new Set<string>(),
  sql: new Set<string>(),
};

/** Preserve offsets while removing separately indexed declarations and imports. */
function moduleSymbol(root: TSNode, source: string, filename: string, lang: CodeLanguage): CodeSymbol | null {
  const calls = lang === "python" ? new Set(["call"]) :
    isJsFamily(lang) || lang === "go" ? new Set(["call_expression", "new_expression"]) : new Set<string>();
  const ranges: { start: number; end: number }[] = [];
  const stack = [root];
  let hasCall = false;
  while (stack.length) {
    const node = stack.pop()!;
    // A decorated definition is one declaration, decorators included: their
    // calls belong to the symbol's chunk, not the module's.
    if (lang === "python" && node.type === "decorated_definition") {
      ranges.push({ start: node.startIndex, end: node.endIndex });
      continue;
    }
    const declaration = SYMBOL_NODE_TYPES[lang].has(node.type) && symbolName(node, lang);
    const arrow = functionBinding(node, lang);
    if (declaration || arrow || IMPORT_NODE_TYPES_PER_LANG[lang].has(node.type)) {
      const wrapper = node.parent?.type === "export_statement" ? node.parent : node;
      const start = wrapper === node ? symbolStart(node, lang).index : wrapper.startIndex;
      ranges.push({ start, end: wrapper.endIndex });
      continue;
    }
    if (calls.has(node.type)) hasCall = true;
    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (child) stack.push(child);
    }
  }
  if (!hasCall) return null;
  const parts: string[] = [];
  let cursor = 0;
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    parts.push(source.slice(cursor, range.start), source.slice(range.start, range.end).replace(/[^\r\n]/g, " "));
    cursor = range.end;
  }
  parts.push(source.slice(cursor));
  const basename = filename.slice(filename.lastIndexOf("/") + 1);
  return { name: "__module__", kind: "module", body: parts.join(""), startLine: 1,
    endLine: root.endPosition.row + 1, enclosing: basename, parentSymbolPath: [basename], docComment: null };
}

/**
 * Walk only the immediate children of root and return file-level
 * imports. Nested imports inside functions are intentionally ignored
 * — their containing symbol's `extractCodeEntities` will pick them up.
 */
function* visitFileImports(
  root: import("web-tree-sitter").Node,
  language: CodeLanguage,
): Generator<FileLevelImport> {
  const importTypes = IMPORT_NODE_TYPES_PER_LANG[language];
  for (let i = 0; i < root.namedChildCount; i++) {
    const child = root.namedChild(i);
    if (!child) continue;
    if (!importTypes.has(child.type)) continue;
    const line = child.startPosition.row + 1;
    // Walk imported identifiers — coarse but safe pass.
    const stack: import("web-tree-sitter").Node[] = [child];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur) break;
      if (
        cur.type === "identifier" ||
        cur.type === "type_identifier" ||
        cur.type === "import_specifier"
      ) {
        // For import_specifier, prefer its `name` field (handles `bar as baz`).
        if (cur.type === "import_specifier") {
          const name = cur.childForFieldName("name") ?? cur.namedChild(0);
          if (name) yield { name: name.text, line };
          continue;
        }
        yield { name: cur.text, line };
        continue;
      }
      if (language === "python" && cur.type === "dotted_name") {
        const last = cur.namedChild(cur.namedChildCount - 1);
        if (last) yield { name: last.text, line };
        continue;
      }
      for (let j = 0; j < cur.namedChildCount; j++) {
        const c = cur.namedChild(j);
        if (c) stack.push(c);
      }
    }
  }
}

/**
 * Parse source code, walk the tree, return one CodeSymbol per top-level
 * (and nested-function) definition. Throws only if the parser itself
 * fails to load — syntax errors in the source are surfaced via
 * `hasParseError` so the caller can log + continue.
 */
export async function chunkCode(
  source: string,
  filename: string,
  language: CodeLanguage,
): Promise<CodeChunked> {
  const parser = await getParser(language);
  // withParsedTree throws ParseTimeoutError on a wall-clock overrun; the
  // per-file try/catch in sweep-code records it and skips the file (no
  // partial/lossy reindex). Otherwise it parses, runs the walk, and frees the
  // tree — including when the walk throws, which is the path the indexer's
  // grammar degrade swallows upstream.
  //
  // Everything we keep is a plain string/number sliced out of `source`, so
  // nothing here holds a Node past the tree's lifetime.
  const { symbols, fileImports, hasParseError } = withParsedTree(
    parser,
    source,
    (tree) => {
      const module = moduleSymbol(tree.rootNode, source, filename, language);
      return {
        symbols: [...visitSymbols(tree.rootNode, language, source), ...(module ? [module] : [])],
        fileImports: Array.from(visitFileImports(tree.rootNode, language)),
        hasParseError: tree.rootNode.hasError,
      };
    },
  );
  // Dedup imports by (name, line).
  const seen = new Set<string>();
  const dedup: FileLevelImport[] = [];
  for (const imp of fileImports) {
    const k = `${imp.name}:${imp.line}`;
    if (seen.has(k)) continue;
    seen.add(k);
    dedup.push(imp);
  }
  // Sort by start line so document order is stable regardless of stack push order.
  symbols.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  // Title = basename (no path) — lets `memrain search` show a friendly source.
  const slash = filename.lastIndexOf("/");
  const title = slash >= 0 ? filename.slice(slash + 1) : filename;
  return {
    frontmatter: {},
    title,
    symbols,
    fileImports: dedup,
    hasParseError,
  };
}
