/**
 * What one caller may do, as `whoami` reports it beyond identity: the write
 * fence, the takes-holder filter, the daily spend cap and what has been spent
 * against it today, and the exact set of tools the caller can call.
 *
 * `callable_tools` comes from the callable predicate (visibility.ts) that
 * `tools/list` narrows with tool packs, so whoami can never claim a tool the
 * caller would be refused, and it lists granted tools in unloaded packs too. A caller without `authInfo` (operator, public bearer, bridge)
 * carries no per-principal knobs: every one of them reads as null.
 */
import type { AuthInfo } from "../core/auth-info.ts";
import { checkClientBudget } from "../core/budget.ts";
import type { Engine } from "../core/engine/interface.ts";
import { OperationError } from "../core/operation-error.ts";
import { toolRefusal, visibleToolDefs, type OwnerGate, type ToolRefusal } from "./visibility.ts";
import { OPERATIONS } from "./operations.ts";
import { nearest } from "../core/did-you-mean.ts";
import { CORE_TOOLS, packForOp, toolPacksEnabled } from "./packs.ts";

export const EXPLAIN_MAX = 20;

export interface ToolExplanation {
  tool: string;
  callable: boolean;
  /** Shown by tools/list now (core, or a loaded pack). */
  listed?: boolean;
  pack?: string;
  reason?: string;
  fix?: string;
}

function refusalText(r: ToolRefusal): { reason: string; fix: string } {
  switch (r.kind) {
    case "public_ingress": return { reason: "not offered on the public ingress", fix: "Connect with an authenticated client (OAuth or a token) instead of the public bearer." };
    case "internal_token": return { reason: "the internal token was not sent", fix: "Send the internal token, or connect with an authenticated client." };
    case "no_write_source": return { reason: "this credential has no write source", fix: "Ask the brain's operator to grant this client a write source." };
    case "operator_only": return { reason: "operator-only: not callable by a client token", fix: "Run it on the brain host (memrain CLI) or from the admin panel." };
    case "insufficient_scope": return { reason: `needs the ${r.requiredScope} scope, which this credential lacks`, fix: `Ask the operator for a token with the ${r.requiredScope} scope.` };
    case "slug_bound": return { reason: "this client is bound to slug prefixes and the tool names no slug", fix: "Use a slug-addressed write tool, or a client without slug bounds." };
    case "trust_floor": return { reason: `this credential reads with a trust floor (${r.floor}) the tool cannot honour`, fix: "Use a credential without a trust floor." };
    case "tool_surface": return r.forced
      ? { reason: `outside the ${r.surface} tool surface the operator forces on /mcp`, fix: "Ask the operator to lift MEMRAIN_MCP_FORCE_SURFACE." }
      : { reason: `outside this credential's ${r.surface} tool surface`, fix: "Ask the operator for a credential with the full tool surface." };
    case "tool_packs_off": return { reason: "tool packs are off, so every callable tool is already listed", fix: "Nothing to load: call the tool you need directly." };
    case "owner_only": return { reason: "for the brain owner only", fix: "Ask the brain owner; their own agent or the brain host can call it." };
    case "folder_rules": return { reason: "folder rules are on, and this tool reads across every folder", fix: "Run it on the brain host (memrain CLI)." };
  }
}

/**
 * whoami {explain}: for each named tool, whether this caller can call it and,
 * when not, why and what would change that. The same predicate as tools/list
 * and dispatch, so an explanation never disagrees with a call.
 */
export function explainTools(
  names: unknown,
  input: Pick<DescribeCallerInput, "authInfo" | "isPublic" | "forbidPublic" | "internalAuthOk" | "ownerGate"> & { loadedPacks: readonly string[] },
): ToolExplanation[] {
  if (!Array.isArray(names) || names.length === 0 || names.length > EXPLAIN_MAX || names.some((n) => typeof n !== "string" || n.length === 0 || n.length > 80)) {
    throw new OperationError("invalid_params", `whoami: \`explain\` takes 1 to ${EXPLAIN_MAX} tool names`, "Pass the tool names you want explained, e.g. [\"page_put\"].");
  }
  const ctx = {
    isPublic: input.isPublic,
    ...(input.internalAuthOk !== undefined ? { internalAuthOk: input.internalAuthOk } : {}),
    ...(input.authInfo !== undefined ? { authInfo: input.authInfo } : {}),
    ...(input.ownerGate !== undefined ? { ownerGate: input.ownerGate } : {}),
  };
  const known = OPERATIONS.map((o) => o.name);
  return (names as string[]).map((tool): ToolExplanation => {
    if (!known.includes(tool)) {
      const guess = nearest(tool, known);
      return { tool, callable: false, reason: "no tool by this name", fix: guess ? `Did you mean ${guess}?` : "request_tools {} lists every tool you may call." };
    }
    const refusal = toolRefusal(tool, ctx, input.forbidPublic);
    if (refusal) return { tool, callable: false, ...refusalText(refusal) };
    const pack = packForOp(tool);
    const listed = !toolPacksEnabled() || CORE_TOOLS.has(tool) || (pack !== null && input.loadedPacks.includes(pack));
    return { tool, callable: true, listed, ...(pack ? { pack } : {}), ...(listed ? {} : { fix: `Callable now by name; request_tools {"pack": "${pack}"} adds it to your tools/list.` }) };
  });
}

export interface DescribeCallerInput {
  authInfo: AuthInfo | undefined;
  isPublic: boolean;
  /** The ingress denylist (isPublicMcpToolForbidden in production). */
  forbidPublic: (toolName: string) => boolean;
  /** False only when the internal token is configured and was not sent. */
  internalAuthOk?: boolean;
  /** Owner and folder state of the caller, for the owner-only tools. */
  ownerGate?: OwnerGate;
  /** Clock seam for the spend day boundary (tests). */
  now?: Date;
}

export interface CallerCapabilities {
  /**
   * True for the trusted operator path: no per-principal grant, not over the
   * public ingress, and past the internal-token wall. The public bearer and an
   * anonymous bridge carry no grant either but are walled, so they are not.
   */
  operator: boolean;
  /** Slug prefixes this principal's writes are fenced to; null = unbounded. */
  bound_slug_prefixes: string[] | null;
  /** Takes holders this principal reads; null = unfiltered. */
  takes_holders: string[] | null;
  /** Daily spend cap in USD; null = uncapped (always null without a grant). */
  budget_usd_per_day: number | null;
  /** Spend so far in the current UTC day, held reservations included; null without a grant. */
  spent_today_usd: number | null;
  /** The key spend is booked under (an enrollment id or the client id); null without a grant. */
  spend_id: string | null;
  /** Every tool this caller can call, in catalog order; tools/list shows a subset of it. */
  callable_tools: string[];
}

export async function describeCaller(
  engine: Engine,
  input: DescribeCallerInput,
): Promise<CallerCapabilities> {
  const { authInfo } = input;
  const callable_tools = visibleToolDefs(
    {
      isPublic: input.isPublic,
      ...(input.internalAuthOk !== undefined ? { internalAuthOk: input.internalAuthOk } : {}),
      ...(authInfo !== undefined ? { authInfo } : {}),
      ...(input.ownerGate !== undefined ? { ownerGate: input.ownerGate } : {}),
    },
    input.forbidPublic,
  ).map((t) => t.name);

  if (authInfo === undefined) {
    return {
      operator: !input.isPublic && input.internalAuthOk !== false,
      bound_slug_prefixes: null,
      takes_holders: null,
      budget_usd_per_day: null,
      spent_today_usd: null,
      spend_id: null,
      callable_tools,
    };
  }

  const spendId = authInfo.spendId ?? authInfo.clientId;
  // A cap resolved with the token is reused; undefined means "not resolved",
  // and the budget check looks it up the way the spend chokepoint does.
  const budget = await checkClientBudget(engine, spendId, input.now ?? new Date(), authInfo.budgetUsdPerDay);
  const bound = authInfo.boundSlugPrefixes;
  return {
    operator: false,
    bound_slug_prefixes: bound !== undefined && bound.length > 0 ? [...bound] : null,
    takes_holders: authInfo.takesHolders !== undefined ? [...authInfo.takesHolders] : null,
    budget_usd_per_day: budget.capUsd,
    spent_today_usd: budget.spentUsd,
    spend_id: spendId,
    callable_tools,
  };
}
