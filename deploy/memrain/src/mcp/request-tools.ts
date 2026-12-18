/**
 * `request_tools`: lists the tool packs, loads one into this credential's
 * tools/list (mcp/pack-state.ts) and returns tool schemas inline.
 *
 * Everything it names or describes passes the caller's callable predicate
 * (the one `tools/call` applies), so it reveals nothing the grant refuses and
 * answers a refused name exactly like an unknown one. Its text is static
 * server text: no stored content.
 */
import { nearest } from "../core/did-you-mean.ts";
import { OperationError } from "../core/operation-error.ts";
import { TOOL_DEFS, type ToolDef } from "./tool_defs.ts";
import { isToolPackName, packForOp, packOps, TOOL_PACK_NAMES, TOOL_PACKS, toolPacksEnabled, UNLISTED_TOOLS, type ToolPackName } from "./packs.ts";
import { loadPack, loadedPacks } from "./pack-state.ts";

export const MAX_REQUESTED_TOOLS = 20;

export interface RequestToolsContext {
  /** The caller's `tools/call` predicate. */
  callable: (name: string) => boolean;
  /** The caller's pack-state key; null when this connection keeps no packs. */
  key: string | null;
  /** Asks the transport to send tools/list_changed; true when it will. Absent off /mcp. */
  notify?: () => boolean;
}

const NO_RELOAD_NOTE = "A host that does not reload tools/list mid-session lists them from its next session; the schemas above describe them meanwhile.";

function canCall(ctx: RequestToolsContext, name: string): boolean {
  return !UNLISTED_TOOLS.has(name) && ctx.callable(name);
}

function callableIn(ctx: RequestToolsContext, pack: ToolPackName): string[] {
  return [...packOps(pack)].filter((n) => canCall(ctx, n)).sort();
}

function schemas(ctx: RequestToolsContext, names: ReadonlySet<string>): ToolDef[] {
  return TOOL_DEFS.filter((t) => names.has(t.name) && canCall(ctx, t.name));
}

/** whoami's `tool_packs`: the packs holding a tool the caller may call, and which of them are loaded. Null when packs are off. */
export function toolPacksReport(ctx: RequestToolsContext): { loaded: ToolPackName[]; available: ToolPackName[] } | null {
  if (!toolPacksEnabled()) return null;
  const available = TOOL_PACK_NAMES.filter((p) => callableIn(ctx, p).length > 0);
  const loaded = loadedPacks(ctx.key).filter((p) => available.includes(p));
  return { loaded, available };
}

/** get_skill's `needs_pack`: unloaded packs holding a tool the skill may use. Empty off /mcp or with packs off. */
export function packsNeeded(ctx: RequestToolsContext, usableTools: readonly string[]): ToolPackName[] {
  if (ctx.key === null || !toolPacksEnabled()) return [];
  const loaded = new Set(loadedPacks(ctx.key));
  const needed = new Set<ToolPackName>();
  for (const tool of usableTools) {
    const pack = packForOp(tool);
    if (pack !== null && !loaded.has(pack)) needed.add(pack);
  }
  return TOOL_PACK_NAMES.filter((p) => needed.has(p));
}

export function requestTools(args: Record<string, unknown>, ctx: RequestToolsContext): Record<string, unknown> {
  if (!toolPacksEnabled()) {
    return { enabled: false, note: "Tool packs are off on this server: tools/list already shows every tool you may call." };
  }
  const pack = args["pack"];
  const tools = args["tools"];
  if (pack !== undefined && !isToolPackName(pack)) {
    throw new OperationError("invalid_params", "request_tools: unknown `pack`", `Pass one of: ${TOOL_PACK_NAMES.join(", ")}.`);
  }
  if (tools !== undefined && (!Array.isArray(tools) || tools.length > MAX_REQUESTED_TOOLS || tools.some((t) => typeof t !== "string"))) {
    throw new OperationError("invalid_params", `request_tools: \`tools\` must be at most ${MAX_REQUESTED_TOOLS} tool names`, "Ask for fewer tools per call.");
  }

  if (pack === undefined && tools === undefined) {
    const loaded = new Set(loadedPacks(ctx.key));
    return {
      packs: TOOL_PACK_NAMES.flatMap((p) => {
        const names = callableIn(ctx, p);
        return names.length > 0 ? [{ pack: p, summary: TOOL_PACKS[p].summary, tools: names, loaded: loaded.has(p) }] : [];
      }),
      note: 'Call request_tools {"pack": "<name>"} to add a pack to your tools/list, or {"tools": [...]} for schemas by name.',
    };
  }

  const out: Record<string, unknown> = {};
  const returned = new Set<string>();
  if (pack !== undefined) {
    const names = callableIn(ctx, pack);
    names.forEach((n) => returned.add(n));
    out["pack"] = pack;
    if (names.length === 0) {
      Object.assign(out, { loaded: false, evicted: [], notified: false, note: `No tool in the '${pack}' pack is callable with your grant.` });
    } else if (ctx.key === null) {
      Object.assign(out, { loaded: false, evicted: [], notified: false,
        note: "This connection keeps no tool packs, so tools/list stays as it is; the schemas are above and the tools are callable by name." });
    } else {
      const before = loadedPacks(ctx.key);
      const r = loadPack(ctx.key, pack);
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
    const callableNames = TOOL_DEFS.map((t) => t.name).filter((n) => canCall(ctx, n));
    for (const name of new Set(tools as string[])) {
      if (canCall(ctx, name) && TOOL_DEFS.some((t) => t.name === name)) {
        returned.add(name);
        continue;
      }
      // A refused tool and an unknown name get the same answer: no existence oracle.
      const hint = nearest(name.slice(0, 100), callableNames);
      notCallable.push({ name: name.slice(0, 100), ...(hint !== null ? { did_you_mean: hint } : {}) });
    }
  }
  out["tools"] = schemas(ctx, returned);
  if (Array.isArray(tools)) out["not_callable"] = notCallable;
  return out;
}
