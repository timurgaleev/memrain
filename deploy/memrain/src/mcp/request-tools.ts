/**
 * `request_tools`: lists the tool packs, loads a pack or single tools into this
 * credential's tools/list (mcp/pack-state.ts) and returns their schemas inline.
 *
 * Everything it names or describes passes the caller's callable predicate
 * (the one `tools/call` applies), so it reveals nothing the grant refuses and
 * answers a refused name exactly like an unknown one. Its text is static
 * server text: no stored content.
 */
import { nearest } from "../core/did-you-mean.ts";
import { OperationError } from "../core/operation-error.ts";
import { TOOL_DEFS, type ToolDef } from "./tool_defs.ts";
import { CORE_TOOLS, isPackName, LISTING_BUDGET_BYTES, listedNames, PACK_NAMES, packForOp, packOps, TOOL_PACKS, toolPacksEnabled, UNLISTED_TOOLS, type PackName } from "./packs.ts";
import { loadPack, loadTools, loadedItems } from "./pack-state.ts";

export const MAX_REQUESTED_TOOLS = 20;

export interface RequestToolsContext {
  /** The caller's `tools/call` predicate. */
  callable: (name: string) => boolean;
  /** The caller's pack-state key; null when this connection keeps no packs. */
  key: string | null;
  /** What its tools/list holds before anything is loaded (`startTools`). */
  start: ReadonlySet<string>;
  /** Asks the transport to send tools/list_changed; true when it will. Absent off /mcp. */
  notify?: () => boolean;
}

const NO_RELOAD_NOTE = "A host that does not reload tools/list mid-session lists them from its next session; the schemas above describe them meanwhile.";

function canCall(ctx: RequestToolsContext, name: string): boolean {
  return !UNLISTED_TOOLS.has(name) && ctx.callable(name);
}

/** "get_page" and "page_get" are one name to an agent that guessed it. */
const wordsOf = (name: string): string => name.split("_").sort().join("_");

/** The callable tool a wrong name most likely meant: at most two edits away, or the same words in another order. */
function nearestTool(name: string, callable: readonly string[]): string | null {
  const asked = name.slice(0, 100).toLowerCase();
  return nearest(asked, callable) ?? callable.find((n) => wordsOf(n) === wordsOf(asked)) ?? null;
}

function callableNames(ctx: RequestToolsContext): string[] {
  return TOOL_DEFS.map((t) => t.name).filter((n) => canCall(ctx, n));
}

/** What an unknown tool name is answered with. It names only tools this caller may call. */
export function unknownToolHint(name: string, ctx: RequestToolsContext): string {
  const hint = nearestTool(name, callableNames(ctx));
  const more = toolPacksEnabled() && canCall(ctx, "request_tools") ? " `request_tools` shows the tools that are not in it." : "";
  return `${hint !== null ? `Did you mean \`${hint}\`? ` : ""}Call tools/list for the available tools.${more}`;
}

/** The callable tools of a pack; of core, those this connection does not start with. */
function callableIn(ctx: RequestToolsContext, pack: PackName): string[] {
  return [...packOps(pack)].filter((n) => canCall(ctx, n) && !(pack === "core" && ctx.start.has(n))).sort();
}

const summaryOf = (pack: PackName): string =>
  pack === "core" ? "The rest of the everyday tools: pages, links, tags, facts, timelines, to-dos and skills." : TOOL_PACKS[pack].summary;

const LINE_CHARS = 140;

/** One line for the catalogue: the first sentence of the tool's text. */
function lineFor(name: string): string {
  const first = (TOOL_DEFS.find((t) => t.name === name)?.description ?? "").split(/(?<=\.)\s/)[0]!;
  return first.length <= LINE_CHARS ? first : `${first.slice(0, LINE_CHARS - 1).trimEnd()}…`;
}

function schemas(ctx: RequestToolsContext, names: ReadonlySet<string>): ToolDef[] {
  return TOOL_DEFS.filter((t) => names.has(t.name) && canCall(ctx, t.name));
}

/** whoami's `tool_packs`: the packs holding a tool the caller may call, and which of them are loaded. Null when packs are off. */
export function toolPacksReport(ctx: RequestToolsContext): { loaded: PackName[]; available: PackName[] } | null {
  if (!toolPacksEnabled()) return null;
  const available = PACK_NAMES.filter((p) => callableIn(ctx, p).length > 0);
  const loaded = loadedItems(ctx.key).filter(isPackName).filter((p) => available.includes(p));
  return { loaded, available };
}

/** The tools this caller's tools/list shows now, before its grant filters them. */
export function listedTools(ctx: RequestToolsContext): ReadonlySet<string> {
  return listedNames(loadedItems(ctx.key), ctx.start);
}

/** get_skill's `needs_pack`: unloaded packs holding a tool the skill may use. Empty off /mcp or with packs off. */
export function packsNeeded(ctx: RequestToolsContext, usableTools: readonly string[]): PackName[] {
  if (ctx.key === null || !toolPacksEnabled()) return [];
  const shown = listedTools(ctx);
  const needed = new Set<PackName>();
  for (const tool of usableTools) {
    const pack = CORE_TOOLS.has(tool) ? "core" : packForOp(tool);
    if (pack !== null && !shown.has(tool)) needed.add(pack);
  }
  return PACK_NAMES.filter((p) => needed.has(p));
}

export function requestTools(args: Record<string, unknown>, ctx: RequestToolsContext): Record<string, unknown> {
  if (!toolPacksEnabled()) {
    return { enabled: false, note: "Tool packs are off on this server: tools/list already shows every tool you may call." };
  }
  const pack = args["pack"];
  const tools = args["tools"];
  if (pack !== undefined && !isPackName(pack)) {
    throw new OperationError("invalid_params", "request_tools: unknown `pack`", `Pass one of: ${PACK_NAMES.join(", ")}.`);
  }
  if (tools !== undefined && (!Array.isArray(tools) || tools.length > MAX_REQUESTED_TOOLS || tools.some((t) => typeof t !== "string"))) {
    throw new OperationError("invalid_params", `request_tools: \`tools\` must be at most ${MAX_REQUESTED_TOOLS} tool names`, "Ask for fewer tools per call.");
  }

  if (pack === undefined && tools === undefined) {
    const loaded = new Set<string>(loadedItems(ctx.key));
    const packs = PACK_NAMES.flatMap((p) => {
      const names = callableIn(ctx, p);
      return names.length > 0 ? [{ pack: p, summary: summaryOf(p), tools: names, about: names.map((n) => `${n}: ${lineFor(n)}`), loaded: loaded.has(p) }] : [];
    });
    if (packs.length === 0) {
      return { packs, note: "tools/list already shows every tool this key may call. Whoever made the key can give it a bigger tool set in the admin panel." };
    }
    return {
      packs,
      note: 'Call request_tools {"tools": ["<name>", ...]} to add single tools to your tools/list, or {"pack": "<name>"} to add a whole pack.',
    };
  }

  const out: Record<string, unknown> = {};
  const returned = new Set<string>();
  if (pack !== undefined) {
    const names = callableIn(ctx, pack);
    names.forEach((n) => returned.add(n));
    out["pack"] = pack;
    if (names.length === 0) {
      Object.assign(out, { loaded: false, evicted: [], notified: false,
        note: pack === "core" ? "Every core tool you may call is in your tools/list from the start." : `No tool in the '${pack}' pack is callable with your grant.` });
    } else if (ctx.key === null) {
      Object.assign(out, { loaded: false, evicted: [], notified: false,
        note: "This connection keeps no tool packs, so tools/list stays as it is; the schemas are above and the tools are callable by name." });
    } else {
      const before = loadedItems(ctx.key);
      const r = loadPack(ctx.key, pack, Date.now(), LISTING_BUDGET_BYTES, ctx.start);
      if (!r.loaded) {
        Object.assign(out, { loaded: false, evicted: [], notified: false, note: `The '${pack}' pack does not fit the tools/list budget beside the core tools; the schemas are above.` });
      } else {
        const changed = !before.includes(pack) || r.evicted.length > 0;
        const notified = changed && (ctx.notify?.() ?? false);
        const evictedNote = r.evicted.length > 0 ? ` To stay within the tools/list budget, ${r.evicted.join(", ")} left the list (still callable).` : "";
        Object.assign(out, { loaded: true, evicted: r.evicted, notified,
          note: `${notified ? "tools/list_changed was sent; the pack is in your next tools/list." : changed ? "Re-list tools (tools/list) to see the pack." : "The pack was already in your tools/list."}${evictedNote} ${NO_RELOAD_NOTE}` });
      }
    }
  }
  const notCallable: Array<{ name: string; did_you_mean?: string }> = [];
  if (Array.isArray(tools)) {
    const callable = callableNames(ctx);
    for (const name of new Set(tools as string[])) {
      if (canCall(ctx, name) && TOOL_DEFS.some((t) => t.name === name)) {
        returned.add(name);
        continue;
      }
      // A refused tool and an unknown name get the same answer: no existence oracle.
      const hint = nearestTool(name, callable);
      notCallable.push({ name: name.slice(0, 100), ...(hint !== null ? { did_you_mean: hint } : {}) });
    }
  }
  // Beside a pack, only the tools it does not hold are added, and the pack's own note stays.
  if (Array.isArray(tools) && pack !== undefined) {
    const beside = [...returned].filter((n) => !packOps(pack).has(n));
    const { added, evicted } = ctx.key === null ? { added: [], evicted: [] } : loadTools(ctx.key, beside, Date.now(), LISTING_BUDGET_BYTES, ctx.start);
    const notified = added.length > 0 && (ctx.notify?.() ?? false);
    Object.assign(out, { added, evicted: [...(out["evicted"] as string[]), ...evicted], notified: out["notified"] === true || notified });
  } else if (Array.isArray(tools)) {
    const { added, evicted } = ctx.key === null ? { added: [], evicted: [] } : loadTools(ctx.key, [...returned], Date.now(), LISTING_BUDGET_BYTES, ctx.start);
    const notified = added.length > 0 && (ctx.notify?.() ?? false);
    const note = returned.size === 0 ? "None of these names is a tool you may call."
      : ctx.key === null ? "This connection keeps no list of its own, so tools/list stays as it is; the tools are callable by name."
      : added.length === 0 ? "These tools are already in your tools/list."
      : `${notified ? "tools/list_changed was sent; they are in your next tools/list." : "Re-list tools (tools/list) to see them."}${evicted.length > 0 ? ` To stay within the tools/list budget, ${evicted.join(", ")} left the list (still callable).` : ""} ${NO_RELOAD_NOTE}`;
    Object.assign(out, { added, evicted, notified, note });
  }
  out["tools"] = schemas(ctx, returned);
  if (Array.isArray(tools)) out["not_callable"] = notCallable;
  return out;
}
