/**
 * The tool surface this build serves is Pro v0.61.0's, all 108 operations,
 * plus request_tools (tool packs), correct, learned and check_claims (0.34.0),
 * and the agent and review tools of 0.36.0 (policy_check, policy_reserve,
 * log_action, ledger, skills_manage, propose_jobs, first_session): none of
 * them is team-only, and fetch, page_put_many, takes_supersede and the three
 * page_kinds tools (0.61.0). The contract names all 125; the operator's tools/list over the HTTP transport lists the
 * core tools (mcp/packs.ts), and with MEMRAIN_MCP_TOOL_PACKS=off every tool
 * but reveal_secret (reached from the admin panel only) and request_tools; a
 * starter-surface credential sees the starter set minus the operator-only tools.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { startServer, type ServerHandle } from "../src/http/server.ts";
import { isPublicMcpToolForbidden } from "../src/http/public_guard.ts";
import { STARTER_TOOLS } from "../src/mcp/surface.ts";
import { TOOL_DEFS } from "../src/mcp/tool_defs.ts";
import { ADMIN_PANEL_ONLY_TOOLS, OPERATOR_ONLY_TOOLS, visibleToolDefs } from "../src/mcp/visibility.ts";
import { CORE_TOOLS } from "../src/mcp/packs.ts";

const TOOLS = [
  "add_fact", "add_tag", "add_timeline_event", "advisor", "backlinks", "check_claims", "chronicle_backfill", "chronicle_day",
  "chronicle_last_seen", "chronicle_on_this_day", "chronicle_since", "code_blast", "code_callees", "code_callers",
  "code_def", "code_flow", "code_refs", "context_delta", "context_pack", "correct", "daemons_status", "entity_facts",
  "entity_recall", "entity_timeline", "extract_facts", "extraction_review", "fact_supersessions", "fetch", "find_anomalies",
  "find_contradictions", "find_experts", "find_orphans", "find_trajectory", "first_session", "forget_fact", "get_agent_job",
  "get_brain_identity", "get_calibration_profile", "get_chunks", "get_ingest_log", "get_job_progress", "get_links",
  "get_raw_data", "get_recent_salience", "get_recent_transcripts", "get_skill", "get_status_snapshot", "get_tags",
  "graph_neighbors", "graph_query", "index", "jobs_cancel", "jobs_get", "jobs_list", "jobs_logs", "jobs_submit",
  "learned", "ledger", "link", "list_brain_skillpack", "list_concepts", "list_link_sources", "list_skills", "list_takes", "log_action", "log_friction",
  "log_ingest", "loops_list", "loops_update", "ontology_conflicts", "ontology_dimensions", "ontology_get",
  "ontology_propose", "page_append", "page_delete", "page_edit", "page_get", "page_kind_explain", "page_kinds", "page_kinds_change", "page_list", "page_put", "page_put_many", "page_rename",
  "page_restore", "page_revert", "page_versions", "policy_check", "policy_reserve", "propose_jobs", "purge_deleted_pages", "put_raw_data", "quarantine_list", "query",
  "recall", "relational_recall", "remove_tag", "request_tools", "resolve_slugs", "retry_job", "reveal_secret", "run_doctor", "search",
  "search_exact", "set_take_status", "skills_manage", "source_health", "sources_list", "sources_status", "stats", "submit_agent",
  "takes_add", "takes_calibration", "takes_resolve", "takes_scorecard", "takes_search", "takes_supersede", "takes_update", "think",
  "traverse_graph", "unlink", "volunteer_chronicle", "volunteer_context", "wanted_pages", "whoami",
];

let tmp: string;
let storage: Storage;
let server: ServerHandle;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-lite-tools-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  server = startServer({ host: "127.0.0.1", port: 0, storage });
});

afterAll(async () => {
  await server.stop();
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("the tool surface", () => {
  // Value: protects=Lite serves every Pro operation and nothing else; fails_when=a tool is added or dropped
  // without updating this snapshot; why_new=Lite is cut from Pro v0.61.0 minus team and hosting, and no
  // operation is team-only; seam=none
  it("TOOL_DEFS names are exactly the v0.61.0 snapshot plus request_tools and the 0.34.0, 0.36.0 and 0.61.0 tools", () => {
    expect(TOOLS.length).toBe(125);
    expect(TOOL_DEFS.map((t) => t.name).sort()).toEqual(TOOLS);
  });

  // Value: protects=the operator's tools/list advertises every tool but the admin-panel-only one;
  // fails_when=the transport filters a served tool or lists reveal_secret; why_new=same; seam=none
  async function listTools(): Promise<string[]> {
    const res = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const body = (await res.json()) as { result: { tools: { name: string }[] } };
    return body.result.tools.map((t) => t.name).sort();
  }

  it("the operator's tools/list over HTTP returns the core tools, and every tool but the admin-panel-only one with packs off", async () => {
    expect(await listTools()).toEqual([...CORE_TOOLS].filter((n) => TOOLS.includes(n)).sort());
    const prev = process.env.MEMRAIN_MCP_TOOL_PACKS;
    process.env.MEMRAIN_MCP_TOOL_PACKS = "off";
    try {
      const listed = await listTools();
      expect(listed).toEqual(TOOLS.filter((n) => !ADMIN_PANEL_ONLY_TOOLS.has(n) && n !== "request_tools"));
      expect(listed.length).toBe(123);
    } finally {
      if (prev === undefined) delete process.env.MEMRAIN_MCP_TOOL_PACKS;
      else process.env.MEMRAIN_MCP_TOOL_PACKS = prev;
    }
  });

  // Value: protects=a starter-surface credential sees only starter tools that exist and that it may call;
  // fails_when=the surface filter stops applying, or a starter name outlives its tool; why_new=same; seam=none
  it("a starter-surface token sees the starter set minus the operator-only tools", () => {
    const auth: AuthInfo = { token: "t", clientId: "starter-client", scopes: ["read", "write"], toolSurface: "starter", isPublic: false, sourceId: "default" };
    const visible = visibleToolDefs({ isPublic: false, authInfo: auth }, isPublicMcpToolForbidden).map((t) => t.name).sort();
    const expected = [...STARTER_TOOLS].filter((n) => TOOLS.includes(n) && !OPERATOR_ONLY_TOOLS.has(n)).sort();
    expect(visible).toEqual(expected);
    expect(visible.length).toBeGreaterThan(0);
  });
});
