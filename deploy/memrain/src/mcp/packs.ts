/**
 * Tool packs: which tools `tools/list` shows before an agent asks for more.
 *
 * A connection lists the CORE tools, or a shorter start list (`startTools`).
 * The rest sit in packs an agent loads with `request_tools {pack}`, or one by one with `{tools}` (mcp/pack-state.ts
 * keeps what each credential loaded). A pack only changes the LISTING: `tools/call` ignores packs, so a
 * tool in an unloaded pack stays callable by name under the same grant, and
 * loading a pack never shows a tool the grant refuses (mcp/visibility.ts
 * `listedToolDefs` filters the callable set, never widens it).
 *
 * A new tool goes into a pack unless it is a daily memory verb;
 * tests/tool_packs.test.ts fails on a tool in neither CORE nor a pack, or in two.
 */
import { SHORT_TOOLS, STARTER_TOOLS, type ToolList } from "./surface.ts";
import { TOOL_DEFS } from "./tool_defs.ts";

export const TOOL_PACK_NAMES = ["code", "takes", "graph", "chronicle", "ontology", "ops", "review", "agent"] as const;
export type ToolPackName = typeof TOOL_PACK_NAMES[number];
/** What `request_tools` takes as a pack: one of the above, or the core tools for a connection that starts with fewer. */
export const PACK_NAMES = ["core", ...TOOL_PACK_NAMES] as const;
export type PackName = typeof PACK_NAMES[number];

export interface ToolPackSpec {
  readonly name: ToolPackName;
  readonly summary: string;
  readonly ops: ReadonlySet<string>;
}

/** Listed on every connection: the daily memory tools and every tool the server instructions or a starter surface name. */
export const CORE_TOOLS: ReadonlySet<string> = new Set([
  "search", "search_exact", "query", "recall", "think", "context_pack", "context_delta", "volunteer_context",
  "whoami", "get_brain_identity",
  "page_get", "fetch", "page_list", "page_put", "page_append", "page_edit", "page_rename", "page_delete", "page_restore",
  "page_revert", "page_versions",
  "link", "unlink", "get_links", "backlinks", "get_chunks", "resolve_slugs",
  "add_tag", "remove_tag", "get_tags",
  "add_fact", "forget_fact", "correct", "fact_supersessions", "entity_facts", "entity_recall", "entity_timeline", "add_timeline_event",
  "loops_list", "loops_update",
  "list_skills", "get_skill", "list_brain_skillpack",
  "get_recent_transcripts", "extract_facts", "log_friction", "sources_list",
  "request_tools",
]);

/** Admin panel only; never listed, in no pack. */
export const UNLISTED_TOOLS: ReadonlySet<string> = new Set(["reveal_secret"]);

export const TOOL_PACKS: Readonly<Record<ToolPackName, ToolPackSpec>> = {
  code: {
    name: "code",
    summary: "Code symbol definitions, references, callers, callees, blast radius and call flow.",
    ops: new Set(["code_def", "code_refs", "code_callers", "code_callees", "code_blast", "code_flow"]),
  },
  takes: {
    name: "takes",
    summary: "Takes (opinions with reasoning), their status, scorecards and calibration.",
    ops: new Set([
      "takes_add", "takes_update", "takes_supersede", "takes_resolve", "takes_search", "list_takes", "set_take_status",
      "takes_scorecard", "takes_calibration", "get_calibration_profile",
    ]),
  },
  graph: {
    name: "graph",
    summary: "Link graph traversal, orphans, wanted pages, experts, contradictions, trajectories and anomalies.",
    ops: new Set([
      "graph_neighbors", "graph_query", "traverse_graph", "relational_recall", "list_link_sources", "find_orphans",
      "wanted_pages", "find_experts", "find_contradictions", "find_trajectory", "find_anomalies", "get_recent_salience",
    ]),
  },
  chronicle: {
    name: "chronicle",
    summary: "Dated events: day views, since a date, on this day, last seen, and backfill.",
    ops: new Set([
      "chronicle_day", "chronicle_since", "chronicle_on_this_day", "chronicle_last_seen", "volunteer_chronicle",
      "chronicle_backfill",
    ]),
  },
  ontology: {
    name: "ontology",
    summary: "Dated traits of people and companies: role, employer, location, what was true when, and where sources disagree; and the kinds of pages.",
    ops: new Set(["ontology_get", "ontology_propose", "ontology_dimensions", "ontology_conflicts", "page_kinds", "page_kind_explain", "page_kinds_change"]),
  },
  ops: {
    name: "ops",
    summary: "Many pages in one call, brain health, jobs, ingest logs, raw data, source status and maintenance.",
    ops: new Set([
      "stats", "advisor", "list_concepts", "jobs_submit", "jobs_cancel", "jobs_list", "jobs_get", "jobs_logs",
      "retry_job", "get_job_progress", "daemons_status", "get_status_snapshot", "run_doctor", "quarantine_list",
      "extraction_review", "purge_deleted_pages", "page_put_many", "index", "log_ingest", "get_ingest_log", "put_raw_data",
      "get_raw_data", "submit_agent", "get_agent_job", "source_health", "sources_status",
    ]),
  },
  review: {
    name: "review",
    summary: "What the background runs learned (keep and undo by id), number checks of a draft against allowed claims, jobs to propose and the first-session suggestion.",
    ops: new Set(["learned", "check_claims", "propose_jobs", "first_session"]),
  },
  agent: {
    name: "agent",
    summary: "The owner's agent action policy, budget holds before a spend, the ledger of outside actions, and skills agents write.",
    ops: new Set(["policy_check", "policy_reserve", "log_action", "ledger", "skills_manage"]),
  },
};

const OP_TO_PACK: ReadonlyMap<string, ToolPackName> = new Map(
  TOOL_PACK_NAMES.flatMap((name) => [...TOOL_PACKS[name].ops].map((op) => [op, name] as const)),
);

export function isToolPackName(value: unknown): value is ToolPackName {
  return typeof value === "string" && Object.hasOwn(TOOL_PACKS, value);
}

export function isPackName(value: unknown): value is PackName {
  return value === "core" || isToolPackName(value);
}

/** The pack that owns `opName`, or null for a core or unlisted tool. */
export function packForOp(opName: string): ToolPackName | null {
  return OP_TO_PACK.get(opName) ?? null;
}

/** The tool names in `pack`. */
export function packOps(pack: PackName): ReadonlySet<string> {
  return pack === "core" ? CORE_TOOLS : TOOL_PACKS[pack].ops;
}

/**
 * What a connection is shown before it loads anything. `canLoad`: it may call
 * `request_tools` and keeps a list of its own. One that cannot is shown every
 * core tool it may call, since a shorter list would be final for it.
 */
export function startTools(list: ToolList | undefined, canLoad: boolean): ReadonlySet<string> {
  if (!canLoad || list === undefined || list === "standard") return CORE_TOOLS;
  return list === "short" ? SHORT_TOOLS : STARTER_TOOLS;
}

/**
 * The most a listing may weigh (`JSON.stringify({tools})` in UTF-8 bytes):
 * core plus every loaded pack stays under it, the oldest pack evicted first.
 * 1,000 B under the 95,000 B session context cap.
 */
export const LISTING_BUDGET_BYTES = 94_000;

const DEF_BYTES: ReadonlyMap<string, number> = new Map(
  TOOL_DEFS.map((t) => [t.name, Buffer.byteLength(JSON.stringify(t))]),
);

/** `JSON.stringify({tools: [...]})` bytes of the named tools' full definitions, without building the string. */
export function listingBytes(names: Iterable<string>): number {
  let total = Buffer.byteLength('{"tools":[]}');
  let n = 0;
  for (const name of names) {
    total += DEF_BYTES.get(name) ?? 0;
    n += 1;
  }
  return total + Math.max(n - 1, 0);
}

/** The tools a credential is shown with these packs and single tools loaded (before its grant filters them). */
export function listedNames(loaded: readonly string[], start: ReadonlySet<string> = CORE_TOOLS): Set<string> {
  return new Set([...start, ...loaded.flatMap((p) => (isPackName(p) ? [...packOps(p)] : [p]))]);
}

let warnedOff = false;

/**
 * `MEMRAIN_MCP_TOOL_PACKS`: on unless `off` (or `0`/`false`). Off is the
 * rollback switch: tools/list shows every callable tool again and
 * `request_tools` is not listed. Read on every request; once the full list
 * is over the budget, the first read in the off state says so.
 */
export function toolPacksEnabled(warn: (msg: string) => void = (msg) => console.warn(msg)): boolean {
  const raw = process.env["MEMRAIN_MCP_TOOL_PACKS"]?.trim().toLowerCase();
  const off = raw === "off" || raw === "0" || raw === "false";
  if (off && !warnedOff) {
    warnedOff = true;
    const bytes = listingBytes(TOOL_DEFS.map((t) => t.name).filter((n) => !UNLISTED_TOOLS.has(n) && n !== "request_tools"));
    if (bytes > LISTING_BUDGET_BYTES) {
      warn(`[mcp] MEMRAIN_MCP_TOOL_PACKS=off: tools/list lists every callable tool, ${bytes} B, over the ${LISTING_BUDGET_BYTES} B budget (accepted as the rollback state)`);
    }
  }
  return !off;
}
