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
  "fetch",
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
  "correct",
  "add_timeline_event",
  "loops_list",
  "request_tools",
]);

/**
 * Which tools an app is SHOWN at the start (`tool_list` on its row). Unlike a
 * surface it refuses nothing: a tool left out stays callable, and
 * `request_tools` adds it to the list. `standard` is every core tool, and what
 * a row with no value gets.
 */
export type ToolList = "standard" | "everyday" | "short";

export function isToolList(v: unknown): v is ToolList {
  return v === "standard" || v === "everyday" || v === "short";
}

/** The `short` list: the memory verbs, finding, reading, saving and correcting a page, and the way to the rest. */
export const SHORT_TOOLS: ReadonlySet<string> = new Set([...VERB_TOOLS, "search", "page_get", "page_put", "correct", "request_tools"]);

/** Apps that keep the list they read first, so a tool added with `request_tools` would not reach them: Codex, ChatGPT, Cursor and Claude's chat app. */
const KEEPS_FIRST_LIST = /codex|chatgpt|openai|cursor|claude\.(?:ai|com)\b/i;

/** The start list of an app that signs in for the first time, told by its name and callback addresses. */
export function newToolList(name: string, redirectUris: readonly string[]): ToolList {
  return [name, ...redirectUris].some((s) => KEEPS_FIRST_LIST.test(s)) ? "everyday" : "short";
}

/** A new key does not say which app will use it, so it gets the list that is safe for an app that never reloads. */
export const NEW_KEY_TOOL_LIST: ToolList = "everyday";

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
