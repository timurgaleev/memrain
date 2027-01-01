/**
 * MCP tool definitions exposed to agent clients.
 *
 * The list is DERIVED from the single-source-of-truth `OPERATIONS` contract in
 * `operations.ts` — each `inputSchema` is generated from the operation's
 * `ParamDef`s, so the JSON-Schema shape MCP clients (Claude Code, Cursor,
 * Codex, …) receive from tools/list can never drift from the param
 * declarations. `inputSchema` follows JSON-Schema draft 7.
 */
import {
  OPERATIONS,
  operationAnnotations,
  operationInputSchema,
  type ToolAnnotations,
} from "./operations.ts";

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
  /** `anthropic/maxResultSizeChars` on the tools that return the text the caller named, whole. */
  _meta?: Record<string, unknown>;
}

/** The most Claude Code accepts; without it, it cuts a long answer and saves the rest to a file. */
const WHOLE_TEXT_RESULT_CHARS = 500_000;
const WHOLE_TEXT_TOOLS: ReadonlySet<string> = new Set(["page_get", "fetch", "get_chunks"]);

export const TOOL_DEFS: readonly ToolDef[] = OPERATIONS.map((op) => ({
  name: op.name,
  description: op.description,
  inputSchema: operationInputSchema(op),
  annotations: operationAnnotations(op),
  ...(WHOLE_TEXT_TOOLS.has(op.name) ? { _meta: { "anthropic/maxResultSizeChars": WHOLE_TEXT_RESULT_CHARS } } : {}),
}));
