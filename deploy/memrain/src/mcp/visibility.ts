/**
 * Which tools a caller may call — the one predicate behind both `tools/list`
 * and `tools/call`.
 *
 * A tool is refused to a caller at one of two layers:
 *
 *   ingress   the HTTP transport's walls: the public-ingress denylist and the
 *             internal-token wall for an anonymous bridge caller;
 *   dispatch  the per-credential gates: a missing write source (fail-closed),
 *             operator-only tools, the per-op OAuth scope, the slug-bound
 *             client's deny-by-default for write tools that name no slug, a
 *             read floor (mcp/read-floor.ts) and a narrowed tool surface
 *             (mcp/surface.ts).
 *
 * Both layers ask this module, and `tools/list` advertises the tools for
 * which it finds no refusal, narrowed by tool packs (`listedToolDefs`).
 * Listed is a subset of callable: a listed tool is never turned away for
 * scope or permission, and a tool the grant refuses is never listed. A tool
 * left out only because its pack is not loaded stays callable; packs never
 * make anything newly reachable. Refusals that depend on the
 * ARGUMENTS (a slug outside the bound prefixes, `extract_facts persist`) are
 * not tool-level and stay in dispatch.
 */
import {
  effectiveWriteSourceIdForIngress,
  isNoSourceSentinel,
  tenantFailClosedEnabled,
  type AuthInfo,
} from "../core/auth-info.ts";
import { hasScope } from "../core/scope.ts";
import { resolveCallerAccess } from "../core/caller-access.ts";
import { resolveFolderAccess } from "../core/folder-access.ts";
import type { Engine } from "../core/engine/interface.ts";
import { OPERATIONS, WRITE_SCOPED_TOOLS } from "./operations.ts";
import { readForceSurfaceEnv, toolOnSurface } from "./surface.ts";
import { refusedUnderFloor } from "./read-floor.ts";
import { TOOL_DEFS, type ToolDef } from "./tool_defs.ts";
import { listedNames, startTools, toolPacksEnabled } from "./packs.ts";
import { loadedItems, packStateKey } from "./pack-state.ts";

const OP_BY_NAME = new Map(OPERATIONS.map((o) => [o.name, o]));

/**
 * Operator-only operational tools. These expose brain-wide state that has no
 * per-source axis — the job queue (jobs_* return another tenant's job
 * payload/result/logs: vault paths, note snippets) and the advisor/stats
 * dashboards (migrations, embed coverage, whole-brain counts, internal-auth
 * config). They are refused for any authenticated tenant principal
 * (`authInfo !== undefined`), i.e. an OAuth `memrain_at_` caller, except that the
 * brain owner's own app reads OWNER_HEALTH_TOOLS. The static
 * daily bearer and the trusted-local/internal path (both `authInfo === undefined`)
 * keep full access — they are the operator. `source_health` is deliberately NOT
 * here: it is the per-source (tenant-safe) health view.
 */
export const OPERATOR_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "quarantine_list",
  "extraction_review",
  // The original value of a redacted credential (and admin panel only, see ADMIN_PANEL_ONLY_TOOLS).
  "reveal_secret",
  "stats",
  "advisor",
  "jobs_submit",
  "jobs_list",
  "jobs_get",
  "jobs_cancel",
  "jobs_logs",
  // Daemon status names the scheduler's host and every daemon's state.
  "daemons_status",
  // list_concepts reads synth_concepts, which has no source axis — its narratives
  // are clustered across EVERY tenant's atoms. An OAuth tenant token is trusted
  // (isPublic:false) so the public denylist doesn't cover it; gate it operator-only
  // so one tenant can never read concepts derived from another tenant's notes.
  // (Proper per-tenant concepts would need a source_id column on synth_concepts.)
  "list_concepts",
  // Job lifecycle mutators/reads share the jobs_* posture: another tenant's
  // job rows carry payload/progress free text.
  "retry_job",
  "get_job_progress",
  // Whole-brain operational snapshots (admin scope).
  "get_status_snapshot",
  "run_doctor",
  // purge_deleted_pages is NOT operator-only: it is gated at the
  // `admin` scope (the per-op scope gate enforces it), reachable by an
  // admin-scoped token. The static bearer + internal
  // path are never gated here anyway.
  // chronicle_backfill sweeps EVERY conversation-shape page in scope and spends
  // (queued) chronicle-extract work — an operator maintenance action, not a
  // tenant-reachable one.
  "chronicle_backfill",
]);

/**
 * The operator-only tools the brain owner's own app may read over /mcp, and
 * only with the `admin` scope and with no folder rule on its reads: counts,
 * states and advice of the whole brain, no arguments, nothing changed. The
 * job tools and list_concepts stay closed, they hold other people's text.
 */
export const OWNER_HEALTH_TOOLS: ReadonlySet<string> = new Set(["stats", "advisor", "daemons_status", "get_status_snapshot", "run_doctor"]);

/**
 * Tools only the admin panel session reaches (http/admin-tool.ts dispatches
 * them directly). No MCP caller lists or calls them, the internal token
 * included: an agent steered by text it read must not be able to pull a kept
 * credential back out.
 */
export const ADMIN_PANEL_ONLY_TOOLS: ReadonlySet<string> = new Set(["reveal_secret"]);

/**
 * Which params of a write op name the slugs it MUTATES — the surface the
 * per-client slug-prefix fence (`oauth_clients.bound_slug_prefixes`) checks.
 * Provenance-only pointers (add_fact's `source_slug`, `source_chunk_id`) are
 * deliberately not listed: the fence bounds what a client can change, not
 * what it can cite. A write/admin op ABSENT from this map names no slug and
 * is refused for bound clients outright (deny-by-default), so a future write
 * tool cannot bypass the fence by omission.
 *
 * DELIBERATELY OUTSIDE the fence: edges/facts the BRAIN derives from an
 * in-prefix page's body (wikilink/mention/typed-link sync, on-write fact
 * extraction). Those are the server's own indexing of ingested content —
 * the background cycle would derive the identical set from the same body —
 * and they never mutate another page's content, only reference it. Fencing
 * them would fork the derivation pipeline per principal for no containment
 * gain.
 */
export const SLUG_PARAMS_BY_WRITE_TOOL: Readonly<Record<string, readonly string[]>> = {
  page_put: ["slug"],
  // No address of its own: every page of the list is held to the prefixes as the page_put call it becomes.
  page_put_many: [],
  page_append: ["slug"],
  page_edit: ["slug"],
  takes_add: ["slug"],
  takes_update: ["slug"],
  takes_supersede: ["slug"],
  takes_resolve: ["slug"],
  page_rename: ["from", "to"],
  page_delete: ["slug"],
  page_restore: ["slug"],
  page_revert: ["slug"],
  add_tag: ["slug"],
  remove_tag: ["slug"],
  add_timeline_event: ["slug"],
  put_raw_data: ["slug"],
  link: ["source_slug", "target_slug"],
  unlink: ["source_slug", "target_slug"],
  add_fact: ["entity_slug"],
  ontology_propose: ["entity"],
};

/**
 * Tools dispatch answers for the brain owner only. `foldersClose` marks the
 * ones whose reads carry no folder terms, so folder rules close them too.
 */
const OWNER_ONLY_TOOLS: Readonly<Record<string, { foldersClose: boolean }>> = {
  learned: { foldersClose: true },
  propose_jobs: { foldersClose: true },
  first_session: { foldersClose: false },
  page_kinds_change: { foldersClose: false },
};

/** What the owner-only tools ask about a caller. */
export interface OwnerGate {
  /** The operator, or a credential bound to the brain owner. */
  owner: boolean;
  /** The caller reads under folder rules. */
  folderRules: boolean;
}

/** The owner gate of one caller, by the same reads dispatch does. */
export async function readOwnerGate(engine: Pick<Engine, "query">, ctx: Pick<CallerContext, "isPublic" | "authInfo">): Promise<OwnerGate> {
  const operator = ctx.authInfo === undefined && !ctx.isPublic;
  const access = await resolveCallerAccess(() => engine, ctx.authInfo, operator || ctx.isPublic);
  const owner = operator || access.owner;
  const folderRules = access.brain?.folderRulesActive === true && await resolveFolderAccess(engine, { member: null, owner }) !== null;
  return { owner, folderRules };
}

export function ownerRefusal(name: string, gate: OwnerGate | undefined): ToolRefusal | null {
  if (gate === undefined || !Object.hasOwn(OWNER_ONLY_TOOLS, name)) return null;
  if (!gate.owner) return { kind: "owner_only" };
  return gate.folderRules && OWNER_ONLY_TOOLS[name]!.foldersClose ? { kind: "folder_rules" } : null;
}

export type ToolRefusal =
  | { kind: "public_ingress" }
  | { kind: "internal_token" }
  | { kind: "no_write_source" }
  | { kind: "operator_only" }
  | { kind: "insufficient_scope"; requiredScope: string }
  | { kind: "slug_bound" }
  | { kind: "trust_floor"; floor: string }
  | { kind: "tool_surface"; surface: "starter" | "verbs" | "lookup"; forced?: true }
  | { kind: "tool_packs_off" }
  | { kind: "owner_only" }
  | { kind: "folder_rules" };

/** What the transport knows about the caller of one request. */
export interface CallerContext {
  isPublic: boolean;
  /** False only when the internal token is configured and was not sent. */
  internalAuthOk?: boolean;
  authInfo?: AuthInfo;
  /** Read by whoever lists tools (readOwnerGate); absent = the owner-only tools are left to dispatch and the health tools are refused. */
  ownerGate?: OwnerGate;
}

/**
 * The transport's walls. `forbidPublic` is the ingress denylist the server
 * route layer supplies (isPublicMcpToolForbidden in production).
 */
export function ingressRefusal(
  name: string,
  ctx: CallerContext,
  forbidPublic: (name: string) => boolean,
): ToolRefusal | null {
  if (!forbidPublic(name)) return null;
  if (ctx.isPublic) return { kind: "public_ingress" };
  if (ADMIN_PANEL_ONLY_TOOLS.has(name)) return { kind: "operator_only" };
  // An authenticated principal is judged on scope in dispatch, not on the
  // internal token — the wall defends against an anonymous bridge sibling.
  if (ctx.internalAuthOk === false && ctx.authInfo === undefined) {
    return { kind: "internal_token" };
  }
  return null;
}

/**
 * The tools that store or change content in the caller's write source. They
 * refuse an authenticated caller with no write source whatever
 * MEMRAIN_TENANT_FAIL_CLOSED says: their unscoped fallback would reach every
 * source's rows. An ordinary key or OAuth client carries `default` when none is
 * named. Dispatch also refuses them on a shared brain when the write source is
 * owner-only and the caller is not the owner.
 */
export const SOURCE_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "loops_update", "correct", "page_put", "page_put_many", "page_append", "page_edit", "page_rename", "page_delete", "page_restore", "page_revert", "index",
  "link", "unlink", "add_tag", "remove_tag", "put_raw_data", "add_fact", "forget_fact", "add_timeline_event", "ontology_propose", "log_ingest",
  "set_take_status", "takes_add", "takes_update", "takes_supersede", "takes_resolve",
]);

/**
 * The per-credential gates dispatch applies before any handler runs, in the
 * order dispatch reports them. The operator path (`authInfo === undefined`)
 * passes every one. `ownerGate` is given for a call over /mcp only; without it
 * the health tools stay refused, the owner's credential included.
 */
export function dispatchRefusal(
  name: string,
  authInfo: AuthInfo | undefined,
  ownerGate?: OwnerGate,
  failClosed: boolean = tenantFailClosedEnabled(),
): ToolRefusal | null {
  if (authInfo === undefined) return null;
  const writeDenied =
    isNoSourceSentinel(effectiveWriteSourceIdForIngress(authInfo, { failClosed: failClosed || SOURCE_WRITE_TOOLS.has(name) }));
  if (writeDenied && WRITE_SCOPED_TOOLS.has(name)) return { kind: "no_write_source" };
  const ownerHealth = ownerGate?.owner === true && authInfo.isPublic !== true && OWNER_HEALTH_TOOLS.has(name);
  if (OPERATOR_ONLY_TOOLS.has(name) && !ownerHealth) return { kind: "operator_only" };
  const scope = ownerHealth ? "admin" : OP_BY_NAME.get(name)?.scope;
  const requiredScope = scope ?? "read";
  if (!hasScope(authInfo.scopes ?? [], requiredScope)) {
    return { kind: "insufficient_scope", requiredScope };
  }
  if (ownerHealth && ownerGate.folderRules) return { kind: "folder_rules" };
  const bound = authInfo.boundSlugPrefixes;
  if (
    bound &&
    bound.length > 0 &&
    (scope === "write" || scope === "admin") &&
    !Object.hasOwn(SLUG_PARAMS_BY_WRITE_TOOL, name)
  ) {
    return { kind: "slug_bound" };
  }
  if (authInfo.minTrust !== undefined && refusedUnderFloor(name)) return { kind: "trust_floor", floor: authInfo.minTrust };
  const surface = authInfo.toolSurface;
  if (surface !== undefined && !toolOnSurface(name, surface)) return { kind: "tool_surface", surface };
  return null;
}

/**
 * The operator's MEMRAIN_MCP_FORCE_SURFACE, for every /mcp caller alike (the
 * operator bearer and the public bearer included). It only adds a refusal on
 * top of the credential's own surface, so it never widens one. The local CLI
 * and in-process callers do not come through /mcp and are not narrowed.
 */
export function forcedSurfaceRefusal(name: string): ToolRefusal | null {
  const forced = readForceSurfaceEnv();
  return forced !== null && !toolOnSurface(name, forced) ? { kind: "tool_surface", surface: forced, forced: true } : null;
}

/**
 * With MEMRAIN_MCP_TOOL_PACKS=off every callable tool is listed, so
 * `request_tools` has nothing to load: /mcp neither lists nor runs it.
 */
export function packsOffRefusal(name: string): ToolRefusal | null {
  return name === "request_tools" && !toolPacksEnabled() ? { kind: "tool_packs_off" } : null;
}

/** Every tool-level refusal a /mcp caller meets, ingress first, as a call would. */
export function toolRefusal(
  name: string,
  ctx: CallerContext,
  forbidPublic: (name: string) => boolean,
): ToolRefusal | null {
  return ingressRefusal(name, ctx, forbidPublic) ?? forcedSurfaceRefusal(name) ?? packsOffRefusal(name) ?? dispatchRefusal(name, ctx.authInfo, ctx.ownerGate) ?? ownerRefusal(name, ctx.ownerGate);
}

/** The `tools/list` answer for this caller: every tool it can actually call. */
export function visibleToolDefs(
  ctx: CallerContext,
  forbidPublic: (name: string) => boolean,
): ToolDef[] {
  return TOOL_DEFS.filter((t) => toolRefusal(t.name, ctx, forbidPublic) === null);
}

/**
 * The `tools/list` answer: the callable tools above, narrowed by tool packs
 * (mcp/packs.ts) to its start list plus the packs and tools this credential loaded. It only
 * filters `visibleToolDefs`, so listed is always a subset of callable, and
 * `tools/call` never asks it: a granted tool in an unloaded pack stays
 * callable. With MEMRAIN_MCP_TOOL_PACKS=off it is every callable tool, as
 * before packs existed (`request_tools` is then refused, see packsOffRefusal).
 */
export function listedToolDefs(
  ctx: CallerContext,
  forbidPublic: (name: string) => boolean,
): ToolDef[] {
  const callable = visibleToolDefs(ctx, forbidPublic);
  if (!toolPacksEnabled()) return callable;
  const key = packStateKey(ctx);
  const start = startTools(ctx.authInfo?.toolList, key !== null && callable.some((t) => t.name === "request_tools"));
  const shown = listedNames(loadedItems(key), start);
  return callable.filter((t) => shown.has(t.name));
}
