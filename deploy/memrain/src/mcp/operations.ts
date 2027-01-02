/**
 * Single source of truth for the MCP tool surface.
 *
 * Each tool is declared once here as an `Operation` — a name, a description,
 * and a `params` map of `ParamDef`s. The JSON-Schema `inputSchema` that
 * `tool_defs.ts` exposes to MCP clients is DERIVED from this contract by
 * `operationInputSchema`, so the schema can never drift from the param
 * declarations (the previous failure mode: 25 hand-maintained inline schemas).
 *
 * `tests/tool_defs_contract.test.ts` pins the generated output against a
 * snapshot of the original hand-written defs, so this refactor is provably a
 * zero-behavior change.
 */

// Expressiveness floor (deliberate): a ParamDef can express
// type/description/minimum/maximum/enum, plus a literal `items` schema for an
// array. A tool that needs a JSON-Schema construct this can't carry (`default`, `pattern`,
// `format`, `oneOf`, nested `properties`) is the escape hatch — hand-write that
// tool's def in tool_defs.ts instead of routing it through the generator, so a
// constraint is never silently dropped expecting the generator to carry it.
import { OperationError } from "../core/operation-error.ts";
import { nearest } from "../core/did-you-mean.ts";
import { MEETING_RECORDERS, PAGE_GROUPS, PAGE_KINDS } from "../core/meetings.ts";
import { TRUST_TIERS } from "../core/trust-tier.ts";
import { LOOP_TYPES } from "../core/loops/detect.ts";

export type ParamType = "string" | "integer" | "number" | "boolean" | "object" | "array";

export interface ParamDef {
  type: ParamType;
  description?: string;
  /** Inclusive lower bound (integer/number). */
  minimum?: number;
  /** Inclusive upper bound (integer/number). */
  maximum?: number;
  /** Most characters a string may have. */
  maxLength?: number;
  /** Allowed string values. */
  enum?: readonly string[];
  /** Listed in the schema's `required` array when true. */
  required?: boolean;
  /**
   * JSON Schema of an array's elements, emitted verbatim. Advertised only:
   * validateParams checks the array itself, and the handler checks each
   * element.
   */
  items?: Readonly<Record<string, unknown>>;
}

export interface Operation {
  name: string;
  callShape?: string;
  description: string;
  /**
   * Authorization scope, co-located with the op. A `"write"` op needs a write
   * source grant (public callers without one are denied); an `"admin"` op needs
   * the admin scope; an `"agent"` op needs the standalone agent scope; default
   * `"read"`. The scope hierarchy lives in
   * core/scope.ts. `WRITE_SCOPED_TOOLS` is DERIVED from this field (see
   * below) so the write set has a single source of truth on the op itself, not
   * a parallel hand-kept list.
   */
  scope?: "read" | "write" | "admin" | "agent";
  /**
   * `"retrieval"`: the result carries stored text, so a non-operator caller's
   * copy is scanned for credentials on the way out (core/output-redaction.ts).
   * Every read op carries it unless it returns only counts, names and config.
   */
  outputRedaction?: "retrieval";
  /** Declaration order is preserved into `properties` + `required`. */
  params: Record<string, ParamDef>;
  /**
   * Names agents reach for that are not this op's arguments, each mapped to
   * the declared one it meant (or `{ hint }` when nothing maps). Used only to
   * word the unknown-argument error: the call is still refused, never remapped.
   */
  argAliases?: Readonly<Record<string, string | { hint: string }>>;
}

/** Build a single JSON-Schema property object from a ParamDef. */
export function paramDefToSchema(def: ParamDef): Record<string, unknown> {
  const out: Record<string, unknown> = { type: def.type };
  if (def.minimum !== undefined) out.minimum = def.minimum;
  if (def.maximum !== undefined) out.maximum = def.maximum;
  if (def.maxLength !== undefined) out.maxLength = def.maxLength;
  if (def.enum !== undefined) out.enum = [...def.enum];
  if (def.items !== undefined) out.items = structuredClone(def.items);
  if (def.description !== undefined) out.description = def.description;
  return out;
}

/** Build the full `inputSchema` (draft-7 object schema) for an operation. */
export function operationInputSchema(op: Operation): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [key, def] of Object.entries(op.params)) {
    properties[key] = paramDefToSchema(def);
    if (def.required) required.push(key);
  }
  const schema: Record<string, unknown> = { type: "object", properties };
  if (required.length > 0) schema.required = required;
  schema.additionalProperties = false;
  return schema;
}

/**
 * Enforce the declared param contract for one operation: a PRESENT param must
 * match its declared type, enum membership, and numeric bounds. Throws
 * `OperationError('invalid_params')` so the dispatch catch renders the
 * structured envelope.
 *
 * Scope decisions:
 *   - A required param that is absent, null or "" is refused here, with the
 *     op's argument list in the suggestion. The per-handler guards stay as the
 *     fallback for callers that bypass the contract; whitespace-only values are
 *     still theirs to judge, since several tools accept them.
 *   - Unknown params ARE rejected, with a did-you-mean hint: a misspelled key
 *     (`page_put {body}` for `markdown_body`) used to be dropped silently and
 *     the write went ahead without it. `MEMRAIN_MCP_LENIENT_ARGS=1` restores the
 *     old accept-and-ignore behavior for a client that cannot be fixed yet.
 *
 * Safe to enforce uniformly: the MCP client derives its params FROM this same
 * contract (the ParamDefs generate the advertised inputSchema), so a
 * well-formed call can never be rejected here — only a malformed one, which the
 * handler would have rejected anyway. Catches the constraints the schema
 * already advertises but individual handlers may not all check by hand.
 */
export function validateParams(
  op: Operation,
  params: Record<string, unknown>,
): void {
  rejectUnknownParams(op, params);
  rejectMissingRequired(op, params);
  const fail = (key: string, reason: string, suggestion: string): never => {
    throw new OperationError(
      "invalid_params",
      `${op.name}: \`${key}\` ${reason}`,
      suggestion,
    );
  };
  for (const [key, def] of Object.entries(op.params)) {
    const v = params[key];
    // Skip ONLY absent params (required presence is checked above). A present `null`
    // is NOT skipped: the contract's declared types are non-nullable
    // (paramDefToSchema emits a bare `type`, never `["t","null"]`), so an
    // explicit null is a malformed value and must fail the type check below
    // rather than slip through to a handler's `?? default`.
    if (v === undefined) continue;

    switch (def.type) {
      case "integer":
        if (typeof v !== "number" || !Number.isInteger(v)) {
          fail(key, "must be an integer", `Pass \`${key}\` as a whole number.`);
        }
        break;
      case "number":
        if (typeof v !== "number" || !Number.isFinite(v)) {
          fail(key, "must be a finite number", `Pass \`${key}\` as a number.`);
        }
        break;
      case "boolean":
        if (typeof v !== "boolean") {
          fail(key, "must be a boolean", `Pass \`${key}\` as true or false.`);
        }
        break;
      case "string":
        if (typeof v !== "string") {
          fail(key, "must be a string", `Pass \`${key}\` as a string.`);
        } else if (def.maxLength !== undefined && v.length > def.maxLength) {
          fail(key, `must be at most ${def.maxLength} characters`, `Pass \`${key}\` in at most ${def.maxLength} characters.`);
        }
        break;
      case "object":
        // typeof null === "object", so null must be rejected explicitly; an
        // array is an object too but not a valid JSON object value here.
        if (typeof v !== "object" || v === null || Array.isArray(v)) {
          fail(key, "must be an object", `Pass \`${key}\` as a JSON object.`);
        }
        break;
      case "array":
        if (!Array.isArray(v)) {
          fail(key, "must be an array", `Pass \`${key}\` as a JSON array.`);
        }
        break;
    }

    if (def.enum && !(typeof v === "string" && def.enum.includes(v))) {
      fail(
        key,
        `must be one of: ${def.enum.join(", ")}`,
        `Pass \`${key}\` as one of: ${def.enum.join(", ")}.`,
      );
    }
    if (
      (def.type === "integer" || def.type === "number") &&
      typeof v === "number"
    ) {
      if (def.minimum !== undefined && v < def.minimum) {
        fail(key, `must be >= ${def.minimum}`, `Pass \`${key}\` >= ${def.minimum}.`);
      }
      if (def.maximum !== undefined && v > def.maximum) {
        fail(key, `must be <= ${def.maximum}`, `Pass \`${key}\` <= ${def.maximum}.`);
      }
    }
  }
}

/** Empty optional read filters mean omission; writes retain their exact values. */
export function normalizeOptionalArgs(op: Operation, params: Record<string, unknown>): Record<string, unknown> {
  if (!operationAnnotations(op).readOnlyHint) return params;
  return Object.fromEntries(Object.entries(params).filter(([key, value]) => {
    const def = Object.hasOwn(op.params, key) ? op.params[key] : undefined;
    if (!def || def.required || key === "source_ids") return true;
    return !(value === null || value === "" || (Array.isArray(value) && value.length === 0) ||
      (value === 0 && def.minimum !== undefined && def.minimum >= 1));
  }));
}

/** One line per argument for a refusal's suggestion: first sentence of its description. */
const MAX_ARG_HINT_CHARS = 120;

function describeArg(key: string, def: ParamDef): string {
  const first = (def.description ?? "").split(/(?<=\.)\s/)[0]!.trim().replace(/\.$/, "");
  const hint = first.length > MAX_ARG_HINT_CHARS ? `${first.slice(0, MAX_ARG_HINT_CHARS)}…` : first;
  return hint ? `\`${key}\` (${def.type}): ${hint}` : `\`${key}\` (${def.type})`;
}

function rejectMissingRequired(op: Operation, params: Record<string, unknown>): void {
  const entries = Object.entries(op.params);
  const missing = entries
    .filter(([k, d]) => d.required && (params[k] === undefined || params[k] === null || params[k] === ""))
    .map(([k]) => `\`${k}\``);
  if (missing.length === 0) return;
  const required = entries.filter(([, d]) => d.required).map(([k, d]) => describeArg(k, d));
  const optional = entries.filter(([, d]) => !d.required).map(([k, d]) => describeArg(k, d));
  const suggestion = [
    `Required: ${required.join("; ")}.`,
    ...(op.callShape ? [`Call shape: ${op.callShape}`] : []),
    ...(optional.length > 0 ? [`Optional: ${optional.join("; ")}.`] : []),
  ].join(" ");
  throw new OperationError(
    "invalid_params",
    `${op.name}: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} required`,
    suggestion,
  );
}

/** Caps on what an unknown-argument error echoes back from the payload. */
const MAX_UNKNOWN_REPORTED = 5;
const MAX_UNKNOWN_KEY_CHARS = 64;

function rejectUnknownParams(op: Operation, params: Record<string, unknown>): void {
  if (process.env.MEMRAIN_MCP_LENIENT_ARGS === "1") return;
  const declared = Object.keys(op.params);
  const unknown = Object.keys(params).filter((k) => !Object.hasOwn(op.params, k));
  if (unknown.length === 0) return;
  const named = unknown.slice(0, MAX_UNKNOWN_REPORTED).map((k) => {
    const shown = `\`${k.length > MAX_UNKNOWN_KEY_CHARS ? `${k.slice(0, MAX_UNKNOWN_KEY_CHARS)}…` : k}\``;
    const alias = op.argAliases && Object.hasOwn(op.argAliases, k) ? op.argAliases[k] : undefined;
    if (typeof alias === "object") return `${shown}: ${alias.hint}`;
    const hint = alias !== undefined && Object.hasOwn(op.params, alias) ? alias : nearest(k, declared);
    return hint ? `${shown}: did you mean \`${hint}\`?` : `${shown} is not an argument.`;
  });
  const more = unknown.length > MAX_UNKNOWN_REPORTED
    ? ` (+${unknown.length - MAX_UNKNOWN_REPORTED} more)`
    : "";
  const accepted = declared.length > 0
    ? `Accepted arguments: ${declared
      .map((k) => (op.params[k]!.required ? `\`${k}\` (required)` : `\`${k}\``))
      .join(", ")}.`
    : `${op.name} takes no arguments.`;
  // The caller's key names go only into the suggestion: `message` is what the
  // request log persists, and it records just the count.
  throw new OperationError(
    "invalid_params",
    `${op.name}: ${unknown.length} unknown argument(s)`,
    `${named.join(" ")}${more} ${accepted}${op.callShape ? ` Call shape: ${op.callShape}` : ""}`,
  );
}

// --- helpers to keep the contract terse + matching the original defs --------
const str = (o: Omit<ParamDef, "type"> = {}): ParamDef => ({ type: "string", ...o });
const int = (o: Omit<ParamDef, "type"> = {}): ParamDef => ({ type: "integer", ...o });
const num = (o: Omit<ParamDef, "type"> = {}): ParamDef => ({ type: "number", ...o });
const bool = (o: Omit<ParamDef, "type"> = {}): ParamDef => ({ type: "boolean", ...o });
const obj = (o: Omit<ParamDef, "type"> = {}): ParamDef => ({ type: "object", ...o });
const arr = (o: Omit<ParamDef, "type"> = {}): ParamDef => ({ type: "array", ...o });
const req = { required: true } as const;
/** Far above any language name the code index stores. */
const MAX_LANG_CHARS = 64;
const takeWriteParams = {
  slug: str({ ...req, description: "Owning live page slug." }),
  expected_version: int({ ...req, minimum: 1, description: "Required current page version." }),
  dry_run: bool({ description: "Preview the bounded row diff without writes or model calls." }),
  plan_hash: str({ description: "Optional SHA-256 from the matching preview." }),
  reason: str({ description: "Optional version reason, up to 500 Unicode code points." }),
  wait_for_index: bool({ description: "Wait for the search mirror after applying." }),
};
const takeFields = {
  claim: str({ description: "Single-line claim, up to 4000 Unicode code points." }),
  kind: str({ enum: ["fact", "take", "bet", "hunch", "prediction", "judgment"] }),
  weight: num({ minimum: 0, maximum: 1 }),
  since: str({ description: "Start date, YYYY-MM-DD." }),
  until: str({ description: "End date, YYYY-MM-DD; requires since." }),
  source: str({ description: "Single-line citation, up to 4000 Unicode code points." }),
};

/** Upper bound on `request_id` length (checked by the dispatch handler). */
export const MAX_REQUEST_ID_LEN = 128;

const expectedVersionParam = int({
  minimum: 0,
  description:
    "`version` from page_get; 0: the page must not exist yet. If it changed meanwhile nothing is written.",
});
const forceParam = bool({
  description:
    "Overwrite whatever is there.",
});
const refuseLoweringParam = bool({
  description: "Refuse if this would lower the page's trust.",
});
const requestIdParam = str({
  description:
    "Your id for this call; a retry with the same id does not write twice.",
});

export const OPERATIONS: readonly Operation[] = [
  {
    name: "search_exact",
    outputRedaction: "retrieval",
    description: "Find pages that contain an exact phrase: a name, number, code or quote that search by meaning may miss. One snippet per page. complete:false means the limit or a 2-second timeout was reached.",
    params: {
      phrase: str({ ...req, description: "1 to 500 characters, taken literally." }),
      case_sensitive: bool(),
      slug_prefix: str(),
      type: str(),
      limit: int({ minimum: 1, maximum: 200, description: "Most pages returned (default 100)." }),
    },
  },
  {
    name: "search",
    outputRedaction: "retrieval",
    description:
      "Find pages by meaning and words. Use it first for a question about the user's people, projects, mail or past work. Each hit has the passages that match ([…] marks text left out) and its date. Hits are not exhaustive: raise k or use offset for a whole set. If `more` is there, call again with more.next.arguments. missing_from_results: query words no hit holds. source_url opens the original.",
    argAliases: { query: "q", limit: "k" },
    params: {
      source_ids: arr({ items: { type: "string" }, description: "Exact source ids, at most 100. Omit: all you may read; [] reads nothing." }),
      types: arr({ items: { type: "string" }, description: "Page types, lower case, at most 20." }),
      kind: str({ enum: [...PAGE_KINDS], description: "meeting: every meeting, whatever recorded it; other: the rest." }),
      slug_prefix: str({ description: "Pages under this address, e.g. projects/x/." }),
      q: str({ ...req, description: "The question in plain words. -word or -\"a phrase\" drops hits with it." }),
      k: int({ minimum: 1, maximum: 100, description: "Hits to return (default 20)." }),
      min_trust: str({ enum: [...TRUST_TIERS], description: "Lowest writer kept: owner > member > agent > external." }),
      token_budget: int({
        minimum: 1,
        maximum: 200000,
        description: "Most text to return, in tokens; whole hits only.",
      }),
      lang: str({
        maxLength: MAX_LANG_CHARS,
        description: "Code in this language, e.g. typescript.",
      }),
      symbol_kind: str({
        description: "Code symbols of this kind, e.g. function.",
      }),
      since: str({
        description: "Dated on or after: ISO date, or 7d/2w/6m/1y back.",
      }),
      until: str({
        description: "Dated on or before; same forms.",
      }),
      near_symbol: str({
        description: "Code: start near this qualified symbol.",
      }),
      walk_depth: int({
        minimum: 0,
        maximum: 2,
        description: "Code: steps along the call graph (default 0).",
      }),
      explain: bool({
        description: "Show why each hit ranks where it does.",
      }),
      offset: int({
        minimum: 0,
        maximum: 1000,
        description: "Skip the first N hits.",
      }),
      cursor: str({ description: "From `more.next`: the hits that did not fit." }),
      mode: str({
        enum: ["conservative", "balanced", "tokenmax"],
        description: "Owner only; ignored for others.",
      }),
    },
  },
  {
    name: "index",
    scope: "write",
    description:
      "Index a markdown document. Either pass `path` (an absolute path the daemon can read) or `sourcePath` + `text` (in-memory).",
    params: {
      path: str({ description: "Absolute path to a .md file." }),
      sourcePath: str(),
      text: str(),
    },
  },
  {
    name: "backlinks",
    outputRedaction: "retrieval",
    description:
      "Pages that link to a page (type wikilink, the default), or documents that mention a tag or a date.",
    params: {
      name: str({ ...req, description: "Page name or slug, tag, or date." }),
      type: str({ enum: ["wikilink", "tag", "date"] }),
      limit: int({ minimum: 1, maximum: 1000 }),
    },
  },
  {
    name: "stats",
    description:
      "How much is indexed: documents, pieces of text, embeddings.",
    params: {},
  },
  {
    name: "source_health",
    description:
      "How much of each source is indexed and how far it is behind. Only the owner sees text that belongs to no source, and the total for the whole brain.",
    params: {},
  },
  {
    name: "log_friction",
    description:
      "Report a problem with the memory: a search miss, a wrong answer, a tool error. Use delight for a surprisingly good result.",
    // Appends a friction_events row that has no source axis, so a read-scoped
    // token must not reach it — the op is a mutation and is tagged as one.
    scope: "write",
    params: {
      kind: str({
        ...req,
        enum: [
          "search-miss",
          "wrong-answer",
          "tool-error",
          "low-confidence",
          "other",
          "delight",
          "phase-marker",
          "interrupted",
        ],
      }),
      query: str(),
      reason: str(),
      sourcePath: str(),
      severity: str({ enum: ["confused", "error", "blocker", "nit"], description: "For problems." }),
      extra: obj({ description: "From a skill, pass {skill: \"<slug>\"}." }),
    },
  },
  {
    name: "page_put",
    callShape: "{slug, markdown_body, expected_version?}",
    scope: "write",
    description:
      "Save a whole page: create it, or replace its full body. Use it for a text worth keeping: notes, a decision, a summary. For one claim use add_fact; for a small change page_edit; to add at the end page_append. Saving the same content again changes nothing. search_pending: search finds it in a few seconds.",
    params: {
      reason: str({ description: "Why, in one line (at most 500 characters)." }),
      slug: str({
        ...req,
        description: "Address in kebab-case, e.g. people/alice or projects/x/plan.",
      }),
      type: str({
        description: "concept, person, company, meeting, idea, journal, note, email, event, decision, task, source or one from page_kinds. Omit: taken from the slug. Others need allowAdHocType.",
      }),
      title: str(),
      compiled_truth: obj({
        description: "Page fields as an object: tags, email, status, …",
      }),
      markdown_body: str({ description: "The whole body. Omit: the body stays." }),
      written_by: str({
        description: "Typed by you or a skill: who wrote it, for the history.",
      }),
      allowAdHocType: bool(),
      allow_empty_body: bool({
        description: "Needed to clear a body on purpose.",
      }),
      allow_shrink: bool({
        description: "Needed to replace a very large page with a much shorter text.",
      }),
      wait_for_index: bool({
        description: "Wait until search can find it. Slower.",
      }),
      expected_version: expectedVersionParam,
      force: forceParam,
      refuse_lowering: refuseLoweringParam,
      request_id: requestIdParam,
    },
  },
  {
    name: "page_put_many",
    callShape: "{pages: [{slug, markdown_body, expected_version?}]}",
    scope: "write",
    description:
      "Save up to 50 whole pages in one call, each as page_put would. The answer says for every page whether it was saved, or why not; a refused page does not stop the others.",
    params: {
      pages: arr({
        ...req,
        items: { type: "object", properties: { slug: { type: "string" }, title: { type: "string" }, markdown_body: { type: "string" }, expected_version: { type: "integer" } }, required: ["slug"] },
        description: "Each as page_put takes it, all its fields allowed.",
      }),
      request_id: str({ description: "Your id for this call; sent again with the same id, a saved page is not written twice." }),
    },
  },
  {
    name: "page_append",
    scope: "write",
    description:
      "Add text to the end of an existing page. page_put creates a page.",
    argAliases: { markdown: "content" },
    params: {
      slug: str(req),
      content: str(req),
      written_by: str(),
      wait_for_index: bool({
        description: "Wait until search can find it. Slower.",
      }),
      refuse_lowering: refuseLoweringParam,
      request_id: requestIdParam,
    },
  },
  {
    name: "page_edit",
    callShape: "{slug, expected_version, edits:[{old_text, new_text}]}",
    scope: "write",
    // The diff quotes the stored lines around the edit.
    outputRedaction: "retrieval",
    description:
      "Change parts of an existing page: replace exact text, or the section under a heading. All edits apply or none. Copy old_text from page_get. Fact and take tables are protected. Returns the new version and a diff.",
    params: {
      reason: str({ description: "Why, in one line (at most 500 characters)." }),
      slug: str({ ...req }),
      expected_version: int({
        ...req,
        minimum: 1,
        description: "`version` from page_get.",
      }),
      edits: arr({
        ...req,
        items: {
          type: "object",
          properties: {
            old_text: { type: "string", minLength: 1, description: "Exact text, found once in the page." },
            heading: { type: "string", minLength: 1, description: "Or: replace the text under this heading." },
            expect_matches: { type: "integer", minimum: 1, maximum: 50, description: "Sections the heading matches (default 1)." },
            new_text: { type: "string", description: "New text; empty deletes." },
          },
          required: ["new_text"],
          additionalProperties: false,
        },
        description: "1 to 50 edits, in order.",
      }),
      written_by: str({
        description: "Typed by you or a skill: who wrote it, for the history.",
      }),
      wait_for_index: bool({
        description: "Wait until search can find it. Slower.",
      }),
      refuse_lowering: refuseLoweringParam,
      request_id: requestIdParam,
    },
  },
  {
    name: "page_rename",
    scope: "write",
    description:
      "Move a page to a new address. History, facts and links move with it and the old address redirects. Imported pages are renamed where they come from.",
    params: {
      from: str(req),
      to: str(req),
      expected_version: int({ ...req, minimum: 1 }),
    },
  },
  {
    name: "page_delete",
    scope: "write",
    description:
      "Delete a page. page_restore brings it back.",
    params: {
      reason: str({ description: "Why, in one line (at most 500 characters)." }),
      slug: str(req),
      written_by: str(),
      expected_version: expectedVersionParam,
      force: forceParam,
    },
  },
  {
    name: "page_restore",
    scope: "write",
    description:
      "Bring back a deleted page.",
    params: {
      slug: str(req),
      written_by: str(),
    },
  },
  {
    name: "page_revert",
    scope: "write",
    description:
      "Put an older body back as a new version. Facts and events saved since stay (listed in saved_since). Refused where a folder is closed to you.",
    params: {
      reason: str({ description: "Why, in one line (at most 500 characters)." }),
      slug: str(req),
      version: int({ ...req, minimum: 1, description: "version_n from page_versions." }),
      written_by: str(),
      expected_version: expectedVersionParam,
      force: forceParam,
    },
  },
  {
    name: "page_get",
    outputRedaction: "retrieval",
    description:
      "Read one page in full, or a part of it. Use it after search, before you quote or change a page. Keep `version`: writes ask for it as expected_version. source_url opens the original.",
    params: {
      slug: str({ description: "One page; or give slugs." }),
      slugs: arr({ items: { type: "string" }, description: "Several pages, or a folder as projects/x/*, in one answer; `more` reads on." }),
      source_id: str({ description: "Source from the search hit, when a slug exists in several." }),
      version: int({ minimum: 1, maximum: 2147483647, description: "Read this older version instead (own pages only)." }),
      offset: int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Byte to start at: next_offset from the last part." }),
      max_bytes: int({ minimum: 4, maximum: 262144, description: "Size of one part in bytes. Returns body_window." }),
      lines: str({ description: "Lines \"N-M\" or \"N-\"." }),
      grep: str({ description: "Only lines with this text; \"a|b\" matches either." }),
      context: int({ minimum: 0, maximum: 5, description: "Lines around each grep match." }),
      section: str({ description: "Only the text under this heading." }),
      known_as_of: str({ description: "ISO time: the page as it was then." }),
      fuzzy: bool({ description: "Accept a near-miss slug." }),
      include_deleted: bool({ description: "Also deleted pages." }),
      include_quarantined: bool({
        description: "Admin only.",
      }),
    },
  },
  {
    name: "fetch",
    outputRedaction: "retrieval",
    description:
      "For apps that read with a search and fetch pair, such as ChatGPT: the text of one search hit as {id, title, text, url, metadata}. metadata.next_id reads a long page on. Other apps: page_get.",
    params: {
      id: str({ ...req, description: "The hit's slug." }),
    },
  },
  {
    name: "page_list",
    outputRedaction: "retrieval",
    description:
      "List pages by type, date, tag or folder, newest first. Use it for \"all my…\" and \"latest…\"; use search for a topic. next_cursor continues.",
    argAliases: {
      prefix: "slug_prefix",
    },
    params: {
      source_ids: arr({ items: { type: "string" }, description: "Exact source ids, at most 100. Omit: all you may read; [] reads nothing." }),
      type: str(),
      kind: str({ enum: [...PAGE_KINDS], description: "meeting: every meeting, newest first; other: the rest." }),
      group: str({ enum: [...PAGE_GROUPS], description: "All files, emails, calendar entries, chats or notes." }),
      recorded_by: str({ enum: [...MEETING_RECORDERS], description: "Meetings this service recorded; hand: written by a person." }),
      since: str({ description: "ISO time of the last change." }),
      tag: str(),
      sort: str({ enum: ["updated_desc", "updated_asc", "created_desc", "slug"] }),
      include_deleted: bool({ description: "Also deleted pages." }),
      include_body: bool({ description: "Default true; false is much shorter." }),
      slug_prefix: str({ description: "Pages under this address, e.g. projects/x/." }),
      name: str({ description: "Part of the title or address, or a pattern: people/*berg." }),
      where: obj({ description: "By page fields: {status: \"active\"}; a list matches any." }),
      cursor: str({ description: "next_cursor, with the same filters." }),
      // Clamp: list_pages caps at 100 (default 50) — a 1000-row
      // window is a needless enumeration amplifier for scoped tokens.
      limit: int({ minimum: 1, maximum: 100, description: "Default 50." }),
    },
  },
  {
    name: "page_versions",
    outputRedaction: "retrieval",
    description:
      "History of a page, newest first.",
    params: {
      slug: str(req),
      limit: int({ minimum: 1, maximum: 200 }),
      include_body: bool({ description: "With the text of each version (own pages only)." }),
    },
  },
  {
    name: "link",
    scope: "write",
    description:
      "Connect two pages with a typed link, e.g. a person works_at a company. Saving it again updates it. works_at and located_at hold one value at a time: give valid_from, and the old one ends.",
    params: {
      valid_from: str({ description: "First day, YYYY-MM-DD." }),
      valid_until: str({ description: "Day after the last, YYYY-MM-DD." }),
      source_slug: str({
        ...req,
        description: "An existing page.",
      }),
      target_slug: str({
        ...req,
        description: "The other page; it need not exist yet.",
      }),
      type: str({
        ...req,
        description: "wikilink, mentions, works_at, attended, founded, advises, invested_in, knows, met, located_at, related_to, supersedes or contradicts. Others need allowAdHocType.",
      }),
      confidence: num({
        minimum: 0,
        maximum: 1,
        description: "Default 1.",
      }),
      source_chunk_id: str(),
      allowAdHocType: bool(),
    },
  },
  {
    name: "unlink",
    scope: "write",
    description:
      "Remove a typed link. A link that comes from the page's text stays (derived_from_text): change the text.",
    params: {
      source_slug: str(req),
      target_slug: str(req),
      type: str(req),
    },
  },
  {
    name: "graph_neighbors",
    outputRedaction: "retrieval",
    description:
      "Links touching slug, newest first, with direction per row. Select outbound, inbound or both and optional type.",
    params: {
      status: str({ enum: ["all", "active", "expired", "future"], description: "Manual link validity; default all; end date exclusive." }),
      as_of: str({ description: "YYYY-MM-DD for a status other than all; default today UTC." }),
      slug: str(req),
      type: str({ description: "Filter to a single link type." }),
      direction: str({
        enum: ["outbound", "inbound", "both"],
        description: "Default `both`.",
      }),
      limit: int({ minimum: 1, maximum: 1000 }),
    },
  },
  {
    name: "graph_query",
    outputRedaction: "retrieval",
    description:
      "Typed links matching type and at least one of source_slug/target_slug; e.g. works_at + a person source finds their companies, or a company target finds its people.",
    params: {
      status: str({ enum: ["all", "active", "expired", "future"], description: "Manual link validity; default all; end date exclusive." }),
      as_of: str({ description: "YYYY-MM-DD for a status other than all; default today UTC." }),
      type: str(req),
      source_slug: str(),
      target_slug: str(),
      limit: int({ minimum: 1, maximum: 1000 }),
    },
  },
  {
    name: "traverse_graph",
    outputRedaction: "retrieval",
    description:
      "Breadth-first graph walk; each node appears once at shortest depth. truncated means eligible nodes within max_depth exceeded limit: narrow type/depth. Defaults: direction outbound, max_depth 3, limit 100.",
    params: {
      status: str({ enum: ["all", "active", "expired", "future"], description: "Manual link validity; default all; end date exclusive." }),
      as_of: str({ description: "YYYY-MM-DD for a status other than all; default today UTC." }),
      start_slug: str(req),
      direction: str({ enum: ["outbound", "inbound", "both"] }),
      type: str(),
      max_depth: int({ minimum: 1, maximum: 10 }),
      limit: int({ minimum: 1, maximum: 1000 }),
    },
  },
  {
    name: "add_fact",
    callShape: "{entity_slug, fact} or {entity_slug, items:[{fact}]}",
    scope: "write",
    description:
      "Save one claim about a person, company or project, in one sentence: a preference, date, role, promise. Use it when the user says \"remember that…\". To correct a fact pass replaces. items saves up to 20 at once. The same claim again is not doubled; withdrawn:true means it was removed before and stays out.",
    argAliases: { facts: "items", memories: "items", text: "fact", content: "fact", claim: "fact", entity: "entity_slug", subject: "entity_slug" },
    params: {
      valid_from: str({ description: "Since when it is true (YYYY-MM-DD)." }),
      kind: str({ enum: ["event", "preference", "commitment", "belief", "fact"] }),
      notability: str({ enum: ["high", "medium", "low"] }),
      claim_metric: str({ description: "For a number: its name, e.g. revenue." }),
      claim_value: num({ description: "The number; unit in claim_unit." }),
      claim_unit: str(),
      claim_period: str(),
      entity_slug: str({
        description: "Whom it is about, e.g. people/alice, or a name. Needed unless each item has one.",
      }),
      fact: str({ description: "One short sentence." }),
      confidence: num({ minimum: 0, maximum: 1 }),
      source_slug: str({ description: "Page it comes from." }),
      source_chunk_id: str(),
      written_by: str(),
      visibility: str({
        enum: ["private", "world"],
        description: "private (default): only the owner of this memory can read it back; world: everyone with access here. Not the owner? Use world.",
      }),
      request_id: requestIdParam,
      facet: str({ description: "A fact about the user: size.<item>, brand, diet, allergy, style, constraint, schedule, household, instruction or other." }),
      replaces: int({
        minimum: 1,
        description: "Id of the fact this one corrects.",
      }),
      items: arr({
        description: "1 to 20 {fact, entity_slug?, confidence?, visibility?, replaces?}; other fields are shared.",
      }),
    },
  },
  {
    name: "add_timeline_event",
    outputRedaction: "retrieval",
    callShape: "{slug, occurred_at, event}",
    scope: "write",
    description:
      "Add a dated event to an existing page: a meeting held, a move, a release. Correct a mistake with a new event.",
    argAliases: { date: "occurred_at", summary: "event" },
    params: {
      slug: str({
        ...req,
        description: "An existing page.",
      }),
      occurred_at: str({
        ...req,
        description: "When it happened (ISO).",
      }),
      event: str(req),
      source_chunk_id: str(),
      request_id: requestIdParam,
    },
  },
  {
    name: "entity_facts",
    outputRedaction: "retrieval",
    description:
      "List facts, most certain first. Give entity_slug for one person or project; omit it to look across all.",
    params: {
      entity_slug: str(),
      query: str({ description: "Rank by closeness to this text." }),
      since: str({ description: "Saved on or after (ISO)." }),
      source_slug: str(),
      order: str({ enum: ["confidence", "recency"] }),
      session: str(),
      grep: str({ description: "Only facts with this text." }),
      visibility: str({ enum: ["private", "world"] }),
      include_forgotten: bool({ description: "Also withdrawn facts." }),
      include_ended: bool({ description: "Also values that have ended." }),
      known_as_of: str({ description: "ISO time: what was known then." }),
      limit: int({ minimum: 1, maximum: 1000 }),
    },
  },
  {
    name: "fact_supersessions",
    outputRedaction: "retrieval",
    description:
      "Facts that were replaced, newest first, each with the id of its replacement.",
    params: {
      entity_slug: str(),
      since: str({ description: "Replaced on or after (ISO)." }),
      limit: int({ minimum: 1, maximum: 1000 }),
    },
  },
  {
    name: "entity_timeline",
    outputRedaction: "retrieval",
    description:
      "Dated events on a page, newest first.",
    params: {
      slug: str(req),
      since: str({ description: "ISO date." }),
      until: str({ description: "ISO date." }),
      limit: int({ minimum: 1, maximum: 1000 }),
    },
  },
  {
    name: "entity_recall",
    outputRedaction: "retrieval",
    description:
      "Everything known about one person, company or project in one call: page, top facts, latest events. Use it for \"what do I know about X?\". page:null: no page yet, or it did not fit (see budget). contested_with lists facts that disagree.",
    argAliases: { entity: "slug" },
    params: {
      slug: str(req),
      query: str({
        description: "Put facts on this subject first.",
      }),
      fact_limit: int({ minimum: 1, maximum: 200 }),
      timeline_limit: int({ minimum: 1, maximum: 200 }),
      redact_body: bool({
        description: "Leave out the page text.",
      }),
      token_budget: int({
        minimum: 1,
        description: "Most text to return, in tokens; budget says what was left out.",
      }),
      include_pending: bool({
        description: "Count facts not yet summed up.",
      }),
    },
  },
  {
    name: "jobs_submit",
    description:
      "Queue a background job; `kind` is one the server knows. The same idempotency_key returns the job already there. parent_job_id ties it to a parent, which is told when it ends.",
    params: {
      kind: str(req),
      payload: obj(),
      priority: int({ minimum: 1, maximum: 10 }),
      max_retries: int({ minimum: 0, maximum: 10 }),
      parent_job_id: str(),
      idempotency_key: str(),
      not_before: str(),
      timeout_ms: int({ minimum: 1, maximum: 2147483647 }),
    },
  },
  {
    name: "jobs_cancel",
    description:
      "Cancel a waiting or running job, and by default every waiting job under it. A running one stops at its next check-in.",
    params: {
      id: str(req),
      cascade: bool(),
      reason: str(),
    },
  },
  {
    name: "jobs_list",
    outputRedaction: "retrieval",
    description:
      "List jobs newest-first; since is an ISO timestamp; limit default 100.",
    params: {
      status: str(),
      kind: str(),
      parent_job_id: str(),
      since: str(),
      limit: int({ minimum: 1, maximum: 1000 }),
    },
  },
  {
    name: "jobs_get",
    outputRedaction: "retrieval",
    description:
      "Get the full detail of a job including payload, result, children, and unread child-done inbox count.",
    params: { id: str(req) },
  },
  {
    name: "jobs_logs",
    outputRedaction: "retrieval",
    description:
      "Compact log view of a job: status, retries, last_error, children count + status breakdown, unread inbox count. Designed to fit in a single chat reply.",
    params: { id: str(req) },
  },
  {
    name: "daemons_status",
    outputRedaction: "retrieval",
    description: "Daemons: schedule, pauses, last run, failure streak, next window, scheduler leader. Owner only.",
    params: {},
  },
  {
    name: "loops_list",
    outputRedaction: "retrieval",
    description:
      "To-dos found in mail, chats, meetings, calendar and documents: replies owed or awaited, promises, unanswered invites. Use it for \"what do I owe?\" and \"who owes me?\". Summaries quote other people's text. stale:true: not synced for 24 hours.",
    params: {
      status: str({ enum: ["open", "done", "dropped", "stale", "all"], description: "Default open." }),
      type: str({ enum: LOOP_TYPES }),
      person: str({ description: "Only with this person: page, name or e-mail." }),
      id: int({ minimum: 1, description: "One to-do, whatever its status." }),
      limit: int({ minimum: 1, maximum: 200 }),
    },
  },
  {
    name: "loops_update",
    scope: "write",
    outputRedaction: "retrieval",
    description:
      "Change a to-do from loops_list: done or dropped closes it, later hides it until a day, reopen brings it back. mute_* stops to-dos from that sender or thread.",
    params: {
      id: int({ ...req, minimum: 1 }),
      action: str({ ...req, enum: ["done", "dropped", "later", "keep", "reopen", "mute_sender", "mute_thread", "unmute_sender", "unmute_thread"] }),
      until: str({ description: "With later: YYYY-MM-DD." }),
      dry_run: bool({ description: "Show, change nothing." }),
    },
  },
  {
    name: "submit_agent",
    description:
      "Queue a read-only research agent under your own grant: it reads only your sources with your client's read tools, spends your daily budget, and stops if your grant changes. Returns a job_id; poll get_agent_job. Needs the 'agent' scope, a client daily budget and a free concurrency slot. Writes nothing.",
    scope: "agent",
    params: {
      task: str({ ...req, description: "What the agent should find out, in plain language (at most 8 KB)." }),
      max_usd: num({ description: "Spend ceiling for this job in USD; clamped to the brain's per-job ceiling." }),
    },
  },
  {
    name: "get_agent_job",
    outputRedaction: "retrieval",
    description:
      "Status and answer of an agent job you submitted with submit_agent: status, stop_reason, final_text, cost_usd, turns and an error when it failed. A job that is not yours reads as not found.",
    scope: "agent",
    params: { job_id: str(req) },
  },
  {
    name: "get_chunks",
    outputRedaction: "retrieval",
    description:
      "The indexed pieces of a page or document, in order. To read a page use page_get. truncated:true: raise from_index by the number returned.",
    params: {
      slug: str({ description: "Page, or give source_path." }),
      source_path: str(),
      from_index: int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "First piece to return." }),
      limit: int({ minimum: 1, maximum: 200, description: "Default 200." }),
    },
  },
  {
    name: "resolve_slugs",
    description:
      "Find the page address for a name, e-mail or phone number. Several close matches: ask the user which one.",
    argAliases: { slugs: "query" },
    params: {
      query: str(req),
      exact: bool({ description: "Only the exact slug, title, alias, e-mail or phone." }),
      limit: int({ minimum: 1, maximum: 100 }),
    },
  },
  {
    name: "add_tag",
    scope: "write",
    description:
      "Add a tag to a page.",
    params: {
      slug: str(req),
      tag: str(req),
    },
  },
  {
    name: "remove_tag",
    scope: "write",
    description:
      "Remove a tag from a page.",
    params: {
      slug: str(req),
      tag: str(req),
    },
  },
  {
    name: "get_tags",
    outputRedaction: "retrieval",
    description:
      "List a page's tags.",
    params: { slug: str(req) },
  },
  {
    name: "relational_recall",
    outputRedaction: "retrieval",
    description:
      "No-LLM relational query about a seed entity ('who works at acme', 'founders of companies alice invested in', up to 3 hops). Returns [{slug, relation, depth, path?}].",
    params: {
      query: str({ ...req, description: "The question; -word drops a slug whose name holds it." }),
      limit: int({ minimum: 1, maximum: 200 }),
      depth: int({ minimum: 1, maximum: 6 }),
    },
  },
  {
    name: "get_links",
    outputRedaction: "retrieval",
    description:
      "Links to and from a page, by type and direction.",
    params: {
      status: str({ enum: ["all", "active", "expired", "future"], description: "By dates on the link (default all)." }),
      as_of: str({ description: "With status: YYYY-MM-DD (default today)." }),
      slug: str(req),
      limit: int({ minimum: 1, maximum: 1000, description: "Per direction (default 1000)." }),
    },
  },
  {
    name: "list_link_sources",
    description:
      "The link-type catalogue with live per-type edge counts. Every KNOWN_LINK_TYPES entry is returned (count 0 when unused), plus any ad-hoc type present in the graph (known:false). Ordered by count DESC then type ASC. Returns [{type, count, known}].",
    params: {},
  },
  {
    name: "find_orphans",
    outputRedaction: "retrieval",
    description:
      "Pages no other page links to, newest first (default 50): new or forgotten ones worth connecting.",
    params: {
      type: str({ description: "Restrict to a single page type (e.g. person)." }),
      limit: int({ minimum: 1, maximum: 1000 }),
      strict: bool({ description: "Only pages with no live page linked in either direction (the count the advisor reports)." }),
      dead_links: bool({ description: "Return the links that point to a page that no longer exists instead: [{source_slug, target_slug, type}]." }),
    },
  },
  {
    name: "wanted_pages",
    outputRedaction: "retrieval",
    description:
      "Pages that are linked to but do not exist yet, most wanted first (default 50), each with up to 3 pages that name it.",
    params: {
      limit: int({ minimum: 1, maximum: 200 }),
    },
  },
  {
    name: "find_experts",
    outputRedaction: "retrieval",
    description:
      "Who knows about a topic: people and companies, by how much you have on them and how recent the contact is. Without topic: the best connected pages.",
    params: {
      topic: str({
        description:
          "Topic query; omitted returns graph hubs.",
      }),
      type: str({ description: "Restrict to a single page type (overrides the person/company default in topic mode)." }),
      explain: bool({
        description:
          "Topic mode only: include the per-result factor breakdown (expertise, recency, salience) behind `score`.",
      }),
      limit: int({ minimum: 1, maximum: 200 }),
    },
  },
  {
    name: "find_contradictions",
    outputRedaction: "retrieval",
    description:
      "Statements in this memory that disagree; costs nothing. With entity_slug: all of one person, company or project, newest first, with the facts that say so; read it before you state a disputed fact. Without: pages marked as contradicting each other, and what the last check found. mode typed: numbers that differ for the same time.",
    params: {
      mode: str({ enum: ["typed"], description: "typed: only numbers of the same unit, period and month." }),
      entity_slug: str({ description: "One person, company or project: everything kept about it that disagrees." }),
      slug: str({ description: "Pairs with this in either address." }),
      severity: str({
        enum: ["low", "medium", "high"],
        description: "Only findings of the last check this serious.",
      }),
      limit: int({ minimum: 1, maximum: 200 }),
    },
  },
  {
    name: "find_trajectory",
    outputRedaction: "retrieval",
    description:
      "How a person, company or project changed over time: its facts and events in one list, oldest first (default 100).",
    params: {
      entity_slug: str({ ...req, description: "The entity to chart (e.g. companies/acme, people/alice)." }),
      metric: str({
        description:
          "Filter to a single canonical metric label (claim_metric, e.g. 'mrr'); timeline events are excluded for a metric query.",
      }),
      kind: str({
        enum: ["metric", "event", "all"],
        description:
          "metric: typed-claim facts only; event: event_type facts + timeline events; all (default): merged chronology.",
      }),
      since: str({ description: "Lower bound (ISO timestamp) on the point's anchor date." }),
      until: str({ description: "Upper bound (ISO timestamp)." }),
      limit: int({ minimum: 1, maximum: 500 }),
    },
  },
  {
    name: "get_recent_salience",
    outputRedaction: "retrieval",
    description:
      "The pages that matter most now, by strong feelings in them and by how many pages link to them.",
    params: {
      type: str({ description: "Filter to a single page type (exact match), e.g. person." }),
      days: int({ minimum: 1, description: "Only pages updated within the last N days. Omit for all-time." }),
      slug_prefix: str({ description: "Optional slug-prefix filter, e.g. 'people' or 'projects/x'." }),
      recency_bias: str({
        enum: ["flat", "on"],
        description:
          "flat (default): pure salience order; on: salience x 1/(1+days_old), 'what's been salient lately'.",
      }),
      limit: int({ minimum: 1, maximum: 200, description: "Max rows (default 20)." }),
    },
  },
  {
    name: "find_anomalies",
    outputRedaction: "retrieval",
    description:
      "Pages that stand out: linked far more than the rest (degree_outlier), or important but not touched for staleDays (stale_salient).",
    params: {
      sigma: num({ minimum: 0, description: "Std-devs above the mean degree to flag a hub (default 2)." }),
      staleDays: int({ minimum: 1, description: "Days an updated_at must lag to count a salient page stale (default 90)." }),
      salienceFloor: num({ minimum: 0, maximum: 1, description: "Salience floor for the stale_salient class (default 0.5)." }),
      limit: int({ minimum: 1, maximum: 200, description: "Max rows per anomaly kind (default 20)." }),
    },
  },
  {
    name: "recall",
    outputRedaction: "retrieval",
    description:
      "Read one fact by its id, with its source. To look for facts use entity_facts.",
    params: {
      id: int({ ...req, minimum: 1, description: "Fact id." }),
    },
  },
  {
    name: "forget_fact",
    scope: "write",
    description:
      "Withdraw a wrong or unwanted fact for good: it is not learned again. To correct it, use add_fact with replaces. similar_active lists close rewordings; ask the user about those.",
    params: {
      id: int({ minimum: 1, description: "Fact id; or give fact_id." }),
      fact_id: int({ minimum: 1, description: "Same as id." }),
      reason: str({ description: "Why, for the history." }),
    },
  },
  {
    name: "correct",
    callShape: "{rule, fact_id?, corrected_fact?, entity?} or {rule_id, decision?}",
    scope: "write",
    description:
      "Save a standing rule the user states (\"never…\", \"always…\") and, in the same call, replace or withdraw the fact it makes wrong. A fact fix without a rule: add_fact with replaces. The owner's rule works at once; anyone else's waits for the owner (see next).",
    params: {
      rule: str({ description: "The rule in the user's words, at most 300 characters." }),
      fact_id: int({ minimum: 1, description: "The wrong fact." }),
      corrected_fact: str({ description: "The right fact; omit to withdraw fact_id." }),
      entity: str({ description: "Page the fact is about." }),
      rule_id: str({ description: "rules/me/<name>: read or decide this rule." }),
      decision: str({ enum: ["approve", "reject", "retire"], description: "With rule_id, owner only." }),
      dry_run: bool({ description: "Show, change nothing." }),
    },
  },
  {
    name: "learned",
    outputRedaction: "retrieval",
    callShape: "{} or {action: keep|undo, ids: [..], versions: {..}} or {action: keep, all: true}",
    scope: "write",
    description:
      "Brain owner only: what the background runs learned since `since`: facts saved, conflicting claims, conflicts settled by date, proposed takes, pages filled in or written overnight, promises found, possible duplicate people; questions first. Each has a stable id; new: true until a list showed it. keep marks items; keep with all only on the user's word, and never for a question. undo takes the change back (a page edited since is refused). days counts per day.",
    params: {
      action: str({ enum: ["list", "keep", "undo", "days"], description: "list (default), keep, undo, or days (counts per day, default 30 days)." }),
      ids: arr({ items: { type: "integer" }, description: "Item ids from list, at most 100 (keep/undo)." }),
      versions: obj({ description: "With undo of a night_page: {id: target.version as listed}; without it the undo is refused." }),
      all: bool({ description: "With keep, instead of ids: every change already listed." }),
      since: str({ description: "ISO date or timestamp, within 30 days; default 7 days ago." }),
      limit: int({ minimum: 1, maximum: 100, description: "Most items listed (default 15)." }),
      kinds: arr({ items: { type: "string", enum: ["fact_added", "conflict_found", "conflict_settled", "take_proposed", "page_filled", "duplicate_to_confirm", "night_page", "promise_found"] }, description: "Only these kinds." }),
      reason: str({ description: "Why it was wrong; recorded on the undo." }),
      dry_run: bool({ description: "With undo: what each undo would do; changes nothing." }),
    },
  },
  {
    name: "check_claims",
    outputRedaction: "retrieval",
    callShape: "{text}",
    description:
      "Check the numbers in a draft BEFORE you state them, against pages marked claims: allowed. Per sentence: supported (with the line), conflicts (another number) or not_found: no allowed claim covers it, which does not make it false.",
    params: {
      text: str({ ...req, description: "The draft, at most 20,000 characters." }),
    },
  },
  {
    name: "propose_jobs",
    callShape: "{} or {action: accept|decline, signal, offer}",
    scope: "write",
    description:
      "Brain owner only: up to three jobs you could take on, from the open to-dos: waiting on the owner, replies owed, replies to chase. Offer one at a time and ask before acting; the time saved is an assumption, never add it up. accept or decline records the user's answer; a declined job is not offered again.",
    params: {
      action: str({ enum: ["list", "accept", "decline"], description: "list (default), accept or decline." }),
      signal: str({ enum: ["waiting_on_you", "owe_reply", "chase_replies"], description: "The job's signal (accept/decline)." }),
      offer: str({ description: "The job's offer id from list (accept)." }),
      days: int({ minimum: 1, maximum: 90, description: "How many days back to look (default 7)." }),
    },
  },
  {
    name: "first_session",
    scope: "write",
    description:
      "Brain owner only: whether the first-session suggestion is armed (it rides context_pack session_start for the first 3 sessions of a brain younger than 14 days), and why not; action off stops it for good and reads the stored state back (say stopped only when verified is true).",
    params: {
      action: str({ enum: ["status", "off"], description: "status (default) or off." }),
    },
  },
  {
    name: "policy_check",
    outputRedaction: "retrieval",
    description:
      "BEFORE you send, spend, publish, delete, sign up or book something for the user, ask here whether the owner's rules allow it: allow, ask, deny or none. Ask the user first whenever requires_approval is true; with none, your app's own approvals decide. Without verb: the rules that apply to you. To hold money, call policy_reserve.",
    params: {
      verb: str({ enum: ["send", "publish", "spend", "delete", "sign_up", "call", "book", "cancel", "dispute", "submit", "return", "use", "renew", "remind", "other"], description: "The outside action; omit to list the rules." }),
      amount: num({ minimum: 0, description: "Money involved; a rule with a limit asks without it. 0 if it costs nothing." }),
      currency: str({ description: "Three-letter code for amount, e.g. USD." }),
      merchant: str({ description: "Merchant or service, when a rule may name it." }),
      to: str({ enum: ["self", "household", "known", "new"], description: "Who it reaches." }),
    },
  },
  {
    name: "policy_reserve",
    callShape: "{verb: \"spend\", amount: 40, currency: \"USD\", summary: \"...\", request_id: \"<uuid>\"}",
    scope: "write",
    description:
      "Before a spend: check the policy and its day/week/month budgets and hold the amount for 24 h in one locked step, so two agents never both take the last of a budget. Returns the policy answer, the budgets left and the hold; deny holds nothing; a spent budget turns the answer into ask, or refuses when the owner enforces it. Settle with log_action {action_id, status: done, spent}. Reuse request_id only to replay.",
    params: {
      verb: str({ enum: ["send", "publish", "spend", "delete", "sign_up", "call", "book", "cancel", "dispute", "submit", "return", "use", "renew", "remind", "other"], description: "The outside action." }),
      amount: num({ minimum: 0, description: "The amount to hold." }),
      currency: str({ description: "Three-letter code, e.g. USD." }),
      summary: str({ description: "What you are about to do, at most 200 characters." }),
      merchant: str({ description: "Merchant or service." }),
      to: str({ enum: ["self", "household", "known", "new"], description: "Who it reaches." }),
      harness: str({ description: "The agent or harness that will act." }),
      request_id: str({ description: "A UUID; reuse it only to replay the same call." }),
    },
  },
  {
    name: "log_action",
    callShape: "{verb: \"cancel\", summary: \"...\", saved: 12, currency: \"USD\", saved_period: \"monthly\", evidence: [\"inbox/x\"]}",
    scope: "write",
    description:
      "Record an outside action you took for the user, or settle a policy_reserve hold (action_id). An amount needs evidence (a page slug you can read) or estimated: true; saved goes with saved_period, never annualized. minutes_saved is an estimate until the owner confirms it. Refunded or undone in full: action_id with status reversed; to correct an action, log the right one with supersedes. Reuse request_id only to replay.",
    params: {
      verb: str({ enum: ["send", "publish", "spend", "delete", "sign_up", "call", "book", "cancel", "dispute", "submit", "return", "use", "renew", "remind", "other"], description: "The outside action." }),
      summary: str({ description: "What was done, at most 200 characters (required when new)." }),
      status: str({ enum: ["proposed", "done", "failed", "cancelled", "reversed"], description: "Default done; reversed undoes a done action_id." }),
      counterparty: str({ description: "Merchant, service or person." }),
      harness: str({ description: "The agent or harness that acted." }),
      currency: str({ description: "Three-letter code for spent/saved." }),
      spent: num({ minimum: 0, description: "Money spent." }),
      saved: num({ minimum: 0, description: "Money saved, with saved_period." }),
      saved_period: str({ enum: ["once", "monthly", "yearly"], description: "Period of saved." }),
      estimated: bool({ description: "The amount is an estimate." }),
      minutes_saved: int({ minimum: 0, maximum: 480, description: "Minutes saved." }),
      evidence: arr({ items: { type: "string" }, description: "Page slugs backing the amount, at most 10." }),
      action_id: str({ description: "The hold or proposed action to settle, or the done one to reverse." }),
      supersedes: str({ description: "The action_id this new action corrects." }),
      request_id: str({ description: "A UUID for a new action, not with action_id; reuse it only to replay." }),
    },
  },
  {
    name: "ledger",
    outputRedaction: "retrieval",
    description:
      "The outside actions on record. Totals for a window, minutes confirmed and estimated apart, money per currency; never add them into one figure. entries: true lists the actions, newest first; action_id or request_id reads one. After a lost response read it here instead of acting again.",
    params: {
      since: str({ description: "<n>d (default 30d) or an ISO date." }),
      entries: bool({ description: "List the actions instead of totals." }),
      verb: str({ enum: ["send", "publish", "spend", "delete", "sign_up", "call", "book", "cancel", "dispute", "submit", "return", "use", "renew", "remind", "other"], description: "Only this verb (entries)." }),
      status: str({ enum: ["reserved", "proposed", "done", "failed", "cancelled", "reversed"], description: "Only this status (entries)." }),
      counterparty: str({ description: "Only this merchant, service or person." }),
      limit: int({ minimum: 1, maximum: 200, description: "Most entries (default 50)." }),
      before: str({ description: "next_before of the last page, for older entries." }),
      action_id: str({ description: "Read one action." }),
      request_id: str({ description: "Read the action you sent with this request_id." }),
    },
  },
  {
    name: "skills_manage",
    callShape: "{action: draft|check|rollback|retire|diff|list, name, body?, version?}",
    scope: "write",
    description:
      "Skills you write for recurring work, kept in the brain. draft (SKILL.md text) -> check -> show the user the report. Only the owner puts a checked version live, on the brain host with memrain skills enable; you cannot. Then list_skills and get_skill serve it, marked as written by an agent. rollback goes back to a version that was live; also retire, diff, list. Yours or the owner's only.",
    params: {
      action: str({ enum: ["list", "draft", "check", "rollback", "retire", "diff"], description: "What to do." }),
      name: str({ description: "Skill name: 2-63 of a-z, 0-9, -." }),
      body: str({ description: "Full SKILL.md text (draft), at most 16 KB once checked." }),
      version: int({ minimum: 1, description: "Version to check or diff against (default the latest)." }),
    },
  },
  {
    name: "get_brain_identity",
    description:
      "Version and counts of this memory: pages, documents, sources.",
    params: {},
  },
  {
    name: "whoami",
    description:
      "Who you are here and what you may do: scopes, sources, daily budget, callable_tools. Use explain when a tool is refused.",
    params: {
      explain: arr({ items: { type: "string" }, description: "Up to 20 tool names: may you call each, why not, and how to fix it." }),
    },
  },
  {
    name: "request_tools",
    description:
      "Get more tools than tools/list shows: pages, links and tags, code, opinions, link graph, events, jobs, agent rules. {} lists them by pack, one line each; {tools} adds tools by name to your list; {pack} adds a whole pack. The schemas come back at once, and you may call a tool you were shown here even if your app does not list it yet.",
    params: {
      // Kept equal to PACK_NAMES in mcp/packs.ts (tests/tool_packs.test.ts); packs.ts cannot be imported here.
      pack: str({ enum: ["core", "code", "takes", "graph", "chronicle", "ontology", "ops", "review", "agent"], description: "A whole pack." }),
      tools: arr({ items: { type: "string" }, description: "Tools to add by name, at most 20." }),
    },
  },
  {
    name: "purge_deleted_pages",
    scope: "admin",
    description:
      "Delete for good the pages deleted more than older_than_hours ago (default 720), with their versions, facts, links and tags. Cannot be undone. Needs admin rights in the source.",
    params: {
      older_than_hours: num({
        minimum: 0,
        description: "Age cutoff in hours. Pages soft-deleted longer ago than this are reaped. Default 720 (30 days).",
      }),
      slugs: arr({
        items: { type: "string" },
        description: "Only these pages, if deleted long enough ago. Their text is blocked from coming back with a later write or import. Omit: every page past the limit.",
      }),
      dry_run: bool({
        description: "Reap nothing; return `planned` (the slugs a real run would reap now) and its `plan_hash`.",
      }),
      expected_plan_hash: str({
        description:
          "The `plan_hash` of an earlier dry run. The purge is refused unless the plan still hashes the same, so exactly the reviewed pages go.",
      }),
    },
  },
  {
    name: "query",
    outputRedaction: "retrieval",
    description:
      "Like search, for broad or vague questions: also adds up to 3 matching facts, and can favour recent or important pages. Use search for a plain lookup.",
    params: {
      source_ids: arr({ items: { type: "string" }, description: "As in search." }),
      types: arr({ items: { type: "string" }, description: "As in search." }),
      kind: str({ enum: [...PAGE_KINDS], description: "As in search." }),
      slug_prefix: str({ description: "As in search." }),
      q: str({ ...req, description: "The question in plain words; -word excludes." }),
      k: int({ minimum: 1, maximum: 100, description: "Hits to return (default 20)." }),
      min_trust: str({ enum: [...TRUST_TIERS], description: "As in search." }),
      offset: int({ minimum: 0, maximum: 1000, description: "Skip the first N hits." }),
      cursor: str({ description: "From `more.next`." }),
      expand: bool({
        description: "Reword the question with a paid model call first. Off by default.",
      }),
      detail: str({
        enum: ["low", "medium", "high"],
        description: "low: one passage per page; medium (default); high: every passage.",
      }),
      mode: str({
        enum: ["conservative", "balanced", "tokenmax"],
        description: "Owner only; ignored for others.",
      }),
      salience: str({
        enum: ["off", "on", "strong"],
        description: "Favour important pages. Omit: decided from the question.",
      }),
      recency: str({
        enum: ["off", "on", "strong"],
        description: "Favour recent pages; strong for 'today'. Omit: decided from the question.",
      }),
      since: str({ description: "ISO date." }),
      until: str({ description: "ISO date." }),
      lang: str({ maxLength: MAX_LANG_CHARS, description: "Code only, as in search." }),
      symbol_kind: str({ description: "Code only." }),
      near_symbol: str({ description: "Code only." }),
      walk_depth: int({ minimum: 0, maximum: 2, description: "Code only." }),
      token_budget: int({ minimum: 1, maximum: 200000, description: "Most text to return, in tokens." }),
      adaptive_return: bool({
        description: "Return a short set sized to the question.",
      }),
      explain: bool({ description: "Show why each hit ranks there." }),
      window: int({ minimum: 0, maximum: 2, description: "Passages to add on each side of a hit." }),
      refine: str({ description: "Old form: a second query blended by weight." }),
      primary_weight: num({ minimum: 0, description: "With refine (default 1)." }),
      refine_weight: num({ minimum: 0, description: "With refine (default 1)." }),
    },
  },
  {
    name: "code_callers",
    outputRedaction: "retrieval",
    description:
      "BEFORE you change a function's signature or behaviour, run this: every place that calls it, with file, line and snippet. An empty answer proves nothing unless readiness.state is ready.",
    params: {
      name: str({ ...req, description: "Bare symbol name to find callers of (e.g. `hybridSearch`)." }),
      limit: int({ minimum: 1, maximum: 1000 }),
      lang: str({ maxLength: MAX_LANG_CHARS, description: "Only this source language (e.g. `typescript`)." }),
    },
  },
  {
    name: "code_callees",
    outputRedaction: "retrieval",
    description:
      "BEFORE you rewrite or move a function, run this: what it calls, by symbol or path:line. An empty answer proves nothing unless readiness.state is ready.",
    params: {
      target: str({
        ...req,
        description:
          "`<path>:<line>` of a symbol body (e.g. `src/x.ts:42`), or a symbol name, bare or qualified (e.g. `save` or `Repo::save`).",
      }),
      limit: int({ minimum: 1, maximum: 1000 }),
      lang: str({ maxLength: MAX_LANG_CHARS, description: "Only this source language (e.g. `typescript`)." }),
    },
  },
  {
    name: "code_def",
    outputRedaction: "retrieval",
    description:
      "Find where a symbol is defined: file, line and snippet. Use it instead of a text search for a name. An empty answer proves nothing unless readiness.state is ready.",
    params: {
      name: str({ ...req, description: "Bare symbol name to locate definitions of (e.g. `hybridSearch`, `Storage`)." }),
      limit: int({ minimum: 1, maximum: 1000 }),
      lang: str({ maxLength: MAX_LANG_CHARS, description: "Only this source language (e.g. `typescript`)." }),
    },
  },
  {
    name: "code_refs",
    outputRedaction: "retrieval",
    description:
      "Where a symbol is imported, used as a type or named without a call. Run it with code_callers BEFORE you rename or delete it. An empty answer proves nothing unless readiness.state is ready.",
    params: {
      name: str({ ...req, description: "Bare symbol name to find references to (e.g. `hybridSearch`)." }),
      limit: int({ minimum: 1, maximum: 1000 }),
      lang: str({ maxLength: MAX_LANG_CHARS, description: "Only this source language (e.g. `typescript`)." }),
    },
  },
  {
    name: "code_blast",
    outputRedaction: "retrieval",
    description:
      "BEFORE you edit a shared function, run this to see what can break: its callers, their callers, by distance. result: ok, not_found or ambiguous (see candidates). An empty answer proves nothing unless readiness.state is ready.",
    params: {
      symbol: str({ ...req, description: "Bare or qualified symbol name (e.g. `performSync` or `Foo::performSync`)." }),
      depth: int({ minimum: 1, maximum: 8, description: "Hop cap. Default 5." }),
      max_nodes: int({ minimum: 1, maximum: 200, description: "Result-set cap. Default 200." }),
      exact: bool({ description: "Skip bare-name disambiguation; treat `symbol` as an exact qualified name." }),
      lang: str({ maxLength: MAX_LANG_CHARS, description: "Walk only this source language; omitted: the start symbol's, when all its definitions share one." }),
    },
  },
  {
    name: "code_flow",
    outputRedaction: "retrieval",
    description:
      "Follow a function down to where it ends: database, network, file or process calls (terminal_nodes). Use it to learn what an entry point does. An empty answer proves nothing unless readiness.state is ready.",
    params: {
      symbol: str({ ...req, description: "Entry-point symbol name (bare or qualified)." }),
      depth: int({ minimum: 1, maximum: 12, description: "Hop cap. Default 8." }),
      max_nodes: int({ minimum: 1, maximum: 200, description: "Result-set cap. Default 200." }),
      exact: bool({ description: "Skip bare-name disambiguation; treat `symbol` as an exact qualified name." }),
      lang: str({ maxLength: MAX_LANG_CHARS, description: "Walk only this source language; omitted: the start symbol's, when all its definitions share one." }),
    },
  },
  {
    name: "volunteer_context",
    outputRedaction: "retrieval",
    description:
      "Give the last turns of the conversation; get the pages of the people and projects named in them. Use it when the talk moves to a new subject.",
    params: {
      window: str({ description: "The last turns; 'user:' and 'assistant:' mark who spoke." }),
      prior_context: str({
        description: "Text you already have; its pages are left out.",
      }),
      max_pages: int({ minimum: 1, maximum: 5, description: "Default 3." }),
      min_confidence: num({ minimum: 0, maximum: 1, description: "Default 0.7." }),
      session_id: str({ description: "For the usage log." }),
      turn: int({ minimum: 0, description: "For the usage log." }),
      stats: bool({ description: "Return usage counts instead." }),
      days: int({ minimum: 1, maximum: 3650, description: "With stats (default 30)." }),
    },
  },
  {
    name: "context_delta",
    outputRedaction: "retrieval",
    description: "What changed since a date: recent pages, facts and events. Use it to catch up.",
    params: {
      since: str({ ...req, description: "YYYY-MM-DD or ISO time." }),
      limit: int({ minimum: 1, maximum: 100, description: "Per part (default 20)." }),
      source_ids: arr({ items: { type: "string" }, description: "As in search." }),
    },
  },
  {
    name: "quarantine_list",
    scope: "admin",
    description: "Operator-only, read-only quarantined IDs/sources/paths/fixed reason codes. No titles, bodies or free-form details. Default 20.",
    params: {
      limit: int({ minimum: 1, maximum: 100 }),
      source_ids: arr({ items: { type: "string" }, description: "Narrow to exact sources; [] reads nothing." }),
    },
  },
  {
    name: "reveal_secret",
    scope: "admin",
    description: "Admin panel only, audited: kept original of a page's redaction marker.",
    params: {
      slug: str({ ...req }),
      fingerprint: str({ ...req }),
    },
  },
  {
    name: "extraction_review",
    scope: "admin",
    description: "Operator-only metadata candidates: missing same-source entity pages and similar facts from at most 200 recent eligible rows; scanned/scan_truncated report bounds. No queues, merges, deletes or models.",
    params: {
      limit: int({ minimum: 1, maximum: 100 }),
      source_ids: arr({ items: { type: "string" }, description: "Narrow to exact sources; [] reads nothing." }),
    },
  },
  {
    name: "context_pack",
    outputRedaction: "retrieval",
    description:
      "Short cards (facts, events) for the people and projects in play, plus the top facts. Call it at the start of a session. An entity without a card is missing or not visible to you.",
    params: {
      slugs: arr({ description: "Pages to make cards for, first ones first (list of text)." }),
      window: str({ description: "Conversation text; people and projects in it get cards too." }),
      max_entities: int({ minimum: 1, maximum: 8, description: "Cards (default 5)." }),
      facts_limit: int({ minimum: 1, maximum: 25, description: "Facts after the cards (default 10)." }),
      token_budget: int({ minimum: 200, maximum: 8000, description: "Default 1500." }),
      min_trust: str({ enum: [...TRUST_TIERS], description: "As in search." }),
      include_rules: bool({ description: "Add the user's standing rules." }),
      profile: bool({ description: "Add the user's own profile." }),
      session_start: bool({ description: "For the start of a session: adds rules, profile and news, and `text`, the whole pack as plain text." }),
    },
  },
  {
    name: "advisor",
    outputRedaction: "retrieval",
    description:
      "What to do next to keep this brain healthy: open migrations, old versions, failed jobs, missing embeddings, setup faults. Each has a severity, the reason and the command that fixes it. Tell the user, and ask before you run a fix.",
    params: {},
  },
  {
    name: "list_brain_skillpack",
    outputRedaction: "retrieval",
    description:
      "List every skill with its triggers and the tools it uses. To find one for a task use list_skills.",
    params: {},
  },
  {
    name: "list_concepts",
    outputRedaction: "retrieval",
    description:
      "Themes found across the notes, the biggest first, each with a short text and how many notes support it.",
    params: {
      limit: int({ minimum: 1, maximum: 200, description: "Max rows (default 50)." }),
    },
  },
  {
    name: "list_takes",
    outputRedaction: "retrieval",
    description:
      "Opinions found in the notes, with weight, domain and status (queued, accepted, rejected). They are proposals; the notes are not changed.",
    params: {
      status: str({ enum: ["queued", "accepted", "rejected", "graded"], description: "Filter by review status." }),
      state: str({ enum: ["open", "overdue", "undated", "resolved"], description: "Filter by deadline and result: open (deadline ahead), overdue (passed, no result yet), undated, resolved." }),
      kind: str({ description: "Filter to one take kind (e.g. bet, judgment)." }),
      domain: str({ description: "Filter to one domain tag." }),
      holder: str({ description: "Filter to one holder (world | brain | people/<slug> | companies/<slug>)." }),
      sort: str({ enum: ["generated_at", "weight"], description: "Sort key. Default generated_at (newest first)." }),
      offset: int({ minimum: 0, maximum: 10000, description: "Skip the first N rows." }),
      limit: int({ minimum: 1, maximum: 200, description: "Max rows (default 50)." }),
    },
  },
  {
    name: "set_take_status",
    scope: "write",
    description:
      "Mark a proposed take (an opinion found in the notes) accepted or rejected. The notes themselves do not change.",
    params: {
      take_key: str({ ...req, description: "The take's take_key (from list_takes)." }),
      status: str({ ...req, enum: ["accepted", "rejected"], description: "New review status." }),
    },
  },
  {
    name: "takes_add",
    scope: "write",
    outputRedaction: "retrieval",
    description: "Add an opinion with its weight and reasons to a page's takes table. Needs your own page and its current version. dry_run shows the result; pass its plan_hash to save exactly that.",
    params: { ...takeWriteParams, ...takeFields, claim: { ...takeFields.claim, ...req },
      kind: { ...takeFields.kind, ...req }, holder: str({ ...req, description: "world, brain, people/<slug> or companies/<slug>; constrained by the credential." }) },
  },
  {
    name: "takes_update",
    scope: "write",
    outputRedaction: "retrieval",
    description: "Change an opinion in a page's takes table. A changed claim loses its old result. dry_run shows the result; pass its plan_hash to save exactly that.",
    params: { ...takeWriteParams, row_num: int({ ...req, minimum: 1, maximum: 2147483647 }),
      ...takeFields, active: bool({ description: "False retracts the row using strikethrough; true reactivates it." }) },
  },
  {
    name: "takes_supersede",
    scope: "write",
    outputRedaction: "retrieval",
    description: "Replace an opinion with a new one when somebody changed their mind: the old row is struck and kept, the new one is added. To fix the wording use takes_update, to record a result takes_resolve. dry_run shows the result; pass its plan_hash to save exactly that.",
    params: { ...takeWriteParams, row_num: int({ ...req, minimum: 1, maximum: 2147483647 }),
      ...takeFields, claim: { ...takeFields.claim, ...req }, weight: { ...takeFields.weight, description: "Default: the old weight minus 0.1." },
      holder: str({ description: "Default: who held the old one. world, brain, people/<slug> or companies/<slug>." }) },
  },
  {
    name: "takes_resolve",
    scope: "write",
    outputRedaction: "retrieval",
    description: "Record how an opinion turned out. Needs the page's current version. dry_run shows the result; pass its plan_hash to save it.",
    params: { ...takeWriteParams, row_num: int({ ...req, minimum: 1, maximum: 2147483647 }),
      quality: str({ ...req, enum: ["correct", "incorrect", "partial", "unresolvable"] }),
      evidence: str({ description: "Single-line evidence, up to 4000 Unicode code points." }),
      value: num({ description: "Finite numeric result, preserved without display rounding." }), unit: str() },
  },
  {
    name: "takes_search",
    outputRedaction: "retrieval",
    description:
      "Find opinions (takes) by the words of the claim, best match first, with weight, domain and status.",
    params: {
      q: str({ ...req, description: "Claim text to match." }),
      limit: int({ minimum: 1, maximum: 200, description: "Max rows (default 50)." }),
    },
  },
  {
    name: "get_calibration_profile",
    outputRedaction: "retrieval",
    description:
      "How well past opinions held up, in words: accuracy, patterns, biases. Null until it has been made.",
    params: {},
  },
  {
    name: "takes_scorecard",
    outputRedaction: "retrieval",
    description:
      "How good past opinions were: right, wrong, accuracy and Brier score. Without a filter also by_holder and by_source, the twelve with most results each. `few` marks a score from fewer than 10 results: do not lean on it.",
    params: {
      domain: str({ description: "Filter to takes tagged with this domain." }),
      holder: str({ description: "Holder (world|brain|<slug>), within the token's takes-holder allow-list." }),
      since: str({ description: "Only takes generated on/after this ISO date (YYYY-MM-DD)." }),
      until: str({ description: "Only takes generated on/before this ISO date (YYYY-MM-DD)." }),
    },
  },
  {
    name: "takes_calibration",
    outputRedaction: "retrieval",
    description:
      "Whether stated confidence matched the results: hit rate against weight, in steps of bucket_size (default 0.1). Empty until opinions have results.",
    params: {
      bucket_size: num({ minimum: 0, maximum: 1, description: "Bucket width in (0,1]. Default 0.1." }),
      domain: str({ description: "Filter to takes tagged with this domain." }),
      holder: str({ description: "Holder (world|brain|<slug>), within the token's takes-holder allow-list." }),
    },
  },
  {
    name: "extract_facts",
    scope: "write",
    description:
      "Pull events, preferences, promises and beliefs out of a text or a page with a paid model. Shows them only; persist:true saves them. To save a claim you already know use add_fact.",
    params: {
      text: str({ description: "Text, or give source_ref." }),
      source_ref: str({ description: "Page slug." }),
      persist: bool({ description: "Save what is found (default false)." }),
      entity_hints: str({ description: "Slugs it is likely about, by comma." }),
      session_id: str(),
      visibility: str({ enum: ["private", "world"], description: "Default private." }),
    },
  },
  {
    name: "list_skills",
    description:
      "Find a procedure kept in this memory for the task at hand. Read the match with get_skill.",
    params: {
      query: str({ description: "The task in a few words." }),
      limit: int({ minimum: 1, maximum: 50, description: "Default 5 with query, else all." }),
    },
  },
  {
    name: "get_skill",
    outputRedaction: "retrieval",
    description:
      "Read one skill: its steps and the tools you may use.",
    params: {
      name: str({ ...req, description: "Slug from list_skills." }),
    },
  },
  {
    name: "get_recent_transcripts",
    outputRedaction: "retrieval",
    description:
      "Latest meetings, mails, journal entries and notes, newest first. Use it to catch up on recent days.",
    params: {
      days: int({ minimum: 0, description: "Default 30." }),
      summary: bool({ description: "true (default): about 300 characters each; false: the text." }),
      limit: int({ minimum: 1, maximum: 200, description: "Default 50." }),
    },
  },
  {
    name: "think",
    scope: "write",
    outputRedaction: "retrieval",
    description:
      "A reasoned answer with citations across many pages, made by a paid model. Use it for a hard question search cannot settle. ran:false: it is turned off here; use search.",
    params: {
      question: str({ ...req }),
      anchor: str({ description: "Start from this page." }),
      rounds: int({ minimum: 1, maximum: 3, description: "Default 1; each more is another paid call." }),
      save: bool({ description: "Owner only: keep the answer as a page." }),
      take: bool({ description: "Owner only: keep the main claim; needs anchor." }),
      model: str({ description: "Another model id." }),
      since: str({ description: "ISO date." }),
      until: str({ description: "ISO date." }),
      with_calibration: bool({ description: "Add how past opinions turned out." }),
      k: int({ minimum: 1, maximum: 50, description: "Pages to read (default 12)." }),
      max_takes: int({ minimum: 1, maximum: 100, description: "Opinions to read (default 20)." }),
      reference_date: str({ description: "The day to treat as today (YYYY-MM-DD)." }),
    },
  },
  {
    name: "put_raw_data",
    scope: "write",
    description:
      "Keep the raw data an importer got for a page (at most 1 MB). It replaces what this source label saved before; no history. The page must exist.",
    params: {
      slug: str({ ...req, description: "The owning page slug; must be a live page." }),
      source: str({ ...req, description: "Data-source label, e.g. an importer name." }),
      data: obj({ ...req, description: "The raw payload (plain JSON object, <= 1 MB serialized)." }),
    },
  },
  {
    name: "get_raw_data",
    outputRedaction: "retrieval",
    description:
      "Read the raw data importers saved for a page, newest first (default 50).",
    params: {
      slug: str(req),
      source: str({ description: "Filter to one data-source label." }),
      limit: int({ minimum: 1, maximum: 200 }),
    },
  },
  {
    name: "log_ingest",
    scope: "write",
    description:
      "Append one ingestion-event row to the audit log (importer/webhook runs, absorb outcomes). Stamped with the caller's write source. WRITE.",
    params: {
      source_type: str({ ...req, description: "Event family, e.g. 'facts:absorb' or an importer name." }),
      source_ref: str({ ...req, description: "What was ingested (path, URL, slug)." }),
      pages_updated: arr({ description: "Slugs touched by the run (array of strings)." }),
      summary: str({ description: "One-line human outcome summary." }),
    },
  },
  {
    name: "get_ingest_log",
    outputRedaction: "retrieval",
    description:
      "What was brought in lately, newest first (default 20).",
    params: {
      source_type: str({ description: "Filter to one event family." }),
      limit: int({ minimum: 1, maximum: 50 }),
    },
  },
  {
    name: "retry_job",
    scope: "write",
    description:
      "Owner only: put a failed or cancelled job back in the queue. found:false: unknown id, or nothing to retry.",
    params: {
      id: str({ ...req, description: "Job id (see jobs_list)." }),
    },
  },
  {
    name: "get_job_progress",
    outputRedaction: "retrieval",
    description:
      "Read a job's live progress envelope: status + the handler-reported `progress` JSON. Cheap poll target while a long job runs. Operator-only; read-only.",
    params: {
      id: str({ ...req, description: "Job id (see jobs_list)." }),
    },
  },
  {
    name: "sources_list",
    description:
      "List the sources you may read (mail accounts, folders, apps) with their ids.",
    params: {
      kind: str({ description: "Filter by source kind." }),
    },
  },
  {
    name: "sources_status",
    description:
      "State of one source: how much is indexed, how far it is behind, failed jobs.",
    params: {
      id: str({ ...req, description: "Source id." }),
    },
  },
  {
    name: "get_status_snapshot",
    outputRedaction: "retrieval",
    description:
      "Owner only: one look at the whole brain: version, counts, health, job queue and the running job.",
    params: {},
  },
  {
    name: "run_doctor",
    description:
      "Owner only: run the health checks and return a report: index, sources, connected apps, jobs. Changes nothing.",
    params: {},
  },
  // --- Life Chronicle: timeline reads + per-entity dimensional ontology -------
  // Reads project event pages (life/events/…) into a day/week/since/on-this-day
  // timeline; the ontology surfaces sourced, bi-temporal dimension=value claims
  // per entity. Diary interiority (life/diary/…) is never mined here and is
  // stripped for non-operator callers. The whole surface is internal-only (see
  // FORBIDDEN_MCP_TOOLS_FROM_PUBLIC) — the public bearer reaches none of it.
  {
    name: "chronicle_day",
    outputRedaction: "retrieval",
    description:
      "What happened on one day, or in its week with week:true. narrative:true adds it as prose. Days are in UTC.",
    params: {
      date: str({ ...req, description: "UTC calendar day, YYYY-MM-DD." }),
      week: bool({ description: "Expand to the ISO week (Mon–Sun) containing `date`." }),
      kind: str({ description: "Filter event projections by event.kind (e.g. 'meeting')." }),
      narrative: bool({ description: "Also return a readable day-by-day prose summary." }),
      limit: int({ minimum: 1, maximum: 1000, description: "Max events (default 200)." }),
    },
  },
  {
    name: "chronicle_since",
    outputRedaction: "retrieval",
    description:
      "What happened since a date, oldest first.",
    params: {
      since: str({ ...req, description: "Lower-bound UTC date, YYYY-MM-DD (inclusive)." }),
      kind: str({ description: "Filter event projections by event.kind." }),
      limit: int({ minimum: 1, maximum: 1000, description: "Max events (default 20)." }),
    },
  },
  {
    name: "chronicle_on_this_day",
    outputRedaction: "retrieval",
    description:
      "What happened on this day in earlier years, latest year first. date defaults to today (UTC).",
    params: {
      date: str({ description: "Target day, YYYY-MM-DD. Defaults to today (UTC)." }),
      limit: int({ minimum: 1, maximum: 1000, description: "Max events (default 50)." }),
    },
  },
  {
    name: "chronicle_last_seen",
    outputRedaction: "retrieval",
    description:
      "When a person, company or project last came up in the events, and how many days ago.",
    params: {
      entity: str({ ...req, description: "Entity slug (e.g. people/alice) or name to match." }),
    },
  },
  {
    name: "ontology_get",
    outputRedaction: "retrieval",
    description:
      "What is true of one person or company: role, employer, location and other traits, each with its source and dates. asof asks about an earlier day. learned_from_notes is what was read out of notes and nobody confirmed.",
    params: {
      entity: str({ ...req, description: "Page of the person or company, e.g. people/alice, or its name." }),
      asof: str({ description: "What was true on this day, YYYY-MM-DD." }),
      min_confidence: num({ minimum: 0, maximum: 1, description: "Leave out values less certain than this." }),
      include_quarantined: bool({ description: "Add values that wait for confirmation." }),
    },
  },
  {
    name: "ontology_propose",
    scope: "write",
    description:
      "Save what is true of a person or company, e.g. role = advisor. A newer value ends the older ones. An older-dated value that says otherwise waits for the user to choose, so give valid_to for what is over: worked there 2020 to 2024.",
    params: {
      entity: str({ ...req, description: "Page of the person or company, e.g. people/alice, or its name." }),
      dimension: str({ ...req, description: "The trait, e.g. role, employer, location." }),
      value: str({ ...req, description: "What it is, e.g. advisor." }),
      source: str({ description: "Page it was read on. Omit when the user said it." }),
      confidence: num({ minimum: 0, maximum: 1, description: "Default 0.7." }),
      valid_from: str({ description: "True since, YYYY-MM-DD. Default today." }),
      valid_to: str({ description: "No longer true from, YYYY-MM-DD. Alone it ends the value that stands now." }),
      confirmed: bool({ description: "The user said this value is the right one: the others that stand now end." }),
      visibility: str({ enum: ["private", "world"], description: "Who may read it. Default private." }),
    },
  },
  {
    name: "ontology_dimensions",
    outputRedaction: "retrieval",
    description:
      "Which traits are kept (role, employer, location, …) and how often each is used.",
    params: {},
  },
  {
    name: "ontology_conflicts",
    outputRedaction: "retrieval",
    description:
      "People and companies for whom two sources give different values of one trait.",
    params: {
      min_confidence: num({ minimum: 0, maximum: 1, description: "Leave out values less certain than this." }),
    },
  },
  {
    name: "page_kinds",
    outputRedaction: "retrieval",
    description:
      "The kinds a page can have (person, meeting, contract, …), how many pages each has, and words on pages that are no kind. For the owner also folders worth a kind of their own.",
    params: {},
  },
  {
    name: "page_kind_explain",
    outputRedaction: "retrieval",
    description:
      "One kind of page: its other words, what follows from it, how many pages it has and the newest ones.",
    params: {
      kind: str({ ...req, description: "Its name or another of its words, e.g. contract." }),
    },
  },
  {
    name: "page_kinds_change",
    outputRedaction: "retrieval",
    scope: "admin",
    callShape: "{changes: [{op: add, one: Contract, folders: [contracts], move_pages: true}]}, then the same with plan_hash",
    description:
      "Brain owner only: add, change or remove kinds of pages. Without plan_hash it shows what would change and which pages would move. Show that to the user; after their yes send the same changes with plan_hash. All of it is done or nothing. No text changes and nothing is paid.",
    params: {
      changes: arr({
        ...req,
        description: "At most 20.",
        items: {
          type: "object",
          properties: {
            op: { type: "string", enum: ["add", "change", "remove"] },
            name: { type: "string", description: "Its short name, e.g. contract. Omit with add: made from one." },
            one: { type: "string", description: "What one is called, e.g. Contract." },
            many: { type: "string", description: "What several are called." },
            nature: { type: "string", enum: ["person", "company", "thing", "page"], description: "thing: has a name people mention, e.g. a project. Default page." },
            expert: { type: "boolean", description: "Can answer who knows about a topic. Default: for person and company." },
            folders: { type: "array", items: { type: "string" }, description: "New pages in them get this kind." },
            aliases: { type: "array", items: { type: "string" }, description: "Other words for it." },
            move_pages: { type: "boolean", description: "Also give it to the plain notes in its folders." },
            move_words: { type: "boolean", description: "Also give it to the pages saved with its other words." },
          },
          required: ["op"],
        },
      }),
      plan_hash: str({ description: "From the preview the user said yes to." }),
    },
  },
  {
    name: "volunteer_chronicle",
    outputRedaction: "retrieval",
    description:
      "Recent events and current traits of the people and projects you name. Use it before a meeting or a call.",
    params: {
      days: int({ minimum: 1, maximum: 50, description: "Lookback window for the recent timeline (default 7)." }),
      entities: arr({ description: "Entity slugs to resolve current ontology for (array or comma-separated string)." }),
    },
  },
  {
    name: "chronicle_backfill",
    scope: "write",
    description:
      "Owner only: queue one PAID model job per older conversation page to find its events. Run dry_run:true first and tell the user the number of pages and the most it can cost.",
    params: {
      dry_run: bool({ description: "Count eligible pages without enqueuing (default false)." }),
      limit: int({ minimum: 1, maximum: 500, description: "Max pages to sweep (default 100)." }),
    },
  },
];

/**
 * Tools that require a write source grant — DERIVED from each op's `scope: "write"`
 * field (the single source of truth). A public caller with no write source is
 * denied these at the dispatch write-scope gate. Previously a hand-maintained Set
 * in dispatch.ts; deriving it from the op removes the parallel-list drift risk
 * (a new write op could be added to OPERATIONS but forgotten in the Set). The
 * dispatch gate imports this instead of keeping its own copy.
 */
export const WRITE_SCOPED_TOOLS: ReadonlySet<string> = new Set(
  // Admin-scoped mutations (purge_deleted_pages) are included: the fail-closed
  // write gate must reject a scopeless authenticated public principal for them
  // too, before the per-op scope gate even runs.
  OPERATIONS.filter((op) => op.scope === "write" || op.scope === "admin").map(
    (op) => op.name,
  ),
);

/**
 * Tools that change state although the per-op scope gate files them under
 * `read` or `agent`. The jobs_* mutators are operator-only (dispatch's
 * OPERATOR_ONLY_TOOLS), and submit_agent queues paid work; none of them may be
 * advertised as read-only, or a client would auto-approve them.
 */
const MUTATING_OUTSIDE_WRITE_SCOPE: ReadonlySet<string> = new Set([
  "jobs_submit",
  "jobs_cancel",
  "submit_agent",
]);

/**
 * Mutating tools that delete, or overwrite without keeping what was there. A
 * save that keeps the earlier version (page_put, page_edit, correct, the takes
 * edits) is not one: a client that asks before destructive calls would ask
 * before every ordinary save.
 */
const DESTRUCTIVE_TOOLS: ReadonlySet<string> = new Set([
  "page_rename",
  "index",
  "page_delete",
  "page_revert",
  "unlink",
  "remove_tag",
  "forget_fact",
  "learned",
  "log_action",
  "skills_manage",
  "page_kinds_change",
  "purge_deleted_pages",
  "jobs_cancel",
  "put_raw_data",
]);

/** Mutating tools whose description promises a repeat call changes nothing. */
const IDEMPOTENT_TOOLS: ReadonlySet<string> = new Set([
  "page_put",
  "page_delete",
  "page_restore",
  "link",
  "unlink",
  "add_tag",
  "remove_tag",
  "forget_fact",
  "set_take_status",
  "put_raw_data",
  "loops_update",
  "correct",
]);

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint: boolean;
}

/**
 * MCP tool annotations, derived from the op's scope so a client's
 * confirm-before-write behaviour follows the same classification the dispatch
 * gates enforce. Every tool works on this brain only, hence `openWorldHint`
 * false. The destructive/idempotent hints are only meaningful on a mutating
 * tool, so a read-only one carries neither.
 */
export function operationAnnotations(op: Operation): ToolAnnotations {
  const mutating =
    op.scope === "write" || op.scope === "admin" || MUTATING_OUTSIDE_WRITE_SCOPE.has(op.name);
  if (!mutating) return { readOnlyHint: true, openWorldHint: false };
  return {
    readOnlyHint: false,
    destructiveHint: DESTRUCTIVE_TOOLS.has(op.name),
    ...(IDEMPOTENT_TOOLS.has(op.name) ? { idempotentHint: true } : {}),
    openWorldHint: false,
  };
}
