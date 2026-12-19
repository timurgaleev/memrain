/**
 * Tool surfaces: how many tools a credential is shown.
 *
 *   full     every tool its scopes allow (the default; nothing changes)
 *   starter  the daily-driver set below
 *   verbs    the seven memory verbs
 *   lookup   read-only lookups for a scoped worker token: search, query,
 *            page_get, get_chunks (personal access tokens only, from
 *            `memrain auth worker`; never a client or profile choice)
 *
 * A surface only ever narrows a grant: mcp/visibility.ts refuses a tool off
 * the credential's surface for tools/list and tools/call alike, so a hidden
 * tool is never callable by guessing its name. verbs ⊆ starter ⊆ full.
 */
export type ToolSurface = "full" | "starter" | "verbs" | "lookup";

/** The surfaces a client, a profile or the admin may pick; `lookup` is minted only by `memrain auth worker`. */
export const TOOL_SURFACES: readonly ToolSurface[] = ["full", "starter", "verbs"];

export function isToolSurface(v: unknown): v is ToolSurface {
  return v === "full" || v === "starter" || v === "verbs";
}

/** What a scoped worker token may call: reads that return pages, nothing that writes, spends or lists the brain. */
export const LOOKUP_TOOLS: ReadonlySet<string> = new Set(["search", "query", "page_get", "get_chunks"]);

export const VERB_TOOLS: ReadonlySet<string> = new Set([
  "recall",
  "add_fact",
  "entity_recall",
  "think",
  "forget_fact",
  "context_pack",
  "context_delta",
]);

export const STARTER_TOOLS: ReadonlySet<string> = new Set([
  ...VERB_TOOLS,
  "whoami",
  "search",
  "query",
  "search_exact",
  "page_get",
  "page_list",
  "page_put",
  "page_edit",
  "page_append",
  "get_links",
  "backlinks",
  "resolve_slugs",
  "entity_facts",
  "entity_timeline",
  "volunteer_context",
  "list_skills",
  "get_skill",
  "list_brain_skillpack",
]);

/** True when `name` is on `surface`; every tool is on the full surface. */
export function toolOnSurface(name: string, surface: ToolSurface): boolean {
  if (surface === "full") return true;
  if (surface === "lookup") return LOOKUP_TOOLS.has(name);
  return (surface === "verbs" ? VERB_TOOLS : STARTER_TOOLS).has(name);
}

let warnedBadForceValue = false;

/**
 * `MEMRAIN_MCP_FORCE_SURFACE`: the operator's incident switch for every /mcp
 * connection. Narrow-only: it is applied on top of each credential's own
 * surface, so it can clamp a deployment down but never widen a credential.
 * Unset or `full` is off; an unknown value is ignored with one warning
 * (ignoring it can only leave surfaces as configured). Read on every request.
 */
export function readForceSurfaceEnv(warn: (msg: string) => void = (msg) => console.warn(msg)): "starter" | "verbs" | null {
  const raw = process.env["MEMRAIN_MCP_FORCE_SURFACE"]?.trim().toLowerCase();
  if (raw === undefined || raw === "" || raw === "full") return null;
  if (raw === "starter" || raw === "verbs") return raw;
  if (!warnedBadForceValue) {
    warnedBadForceValue = true;
    warn(`[mcp] ignoring unknown MEMRAIN_MCP_FORCE_SURFACE="${raw.slice(0, 40)}" (use verbs | starter | full); surfaces stay as configured`);
  }
  return null;
}
