/**
 * The owner's agent action policy: before an outside action (send, spend,
 * publish, ...), an agent asks whether it may act, and the answer comes from
 * rules the owner wrote on the brain host (agent_policy_rules, migration 240).
 *
 * Matching: live rules for the verb (or `any`) that fit the action's merchant
 * and recipient when they name one, and apply to the caller (no member_id, or
 * the caller's member). The most specific rule wins (member, then merchant,
 * then recipient, then the verb itself before `any`); among equals the
 * strictest decision (deny > ask > allow). An amount over a rule's
 * max_amount turns allow into ask, and so does a merchant or recipient the
 * agent left out when naming it could bring a stricter answer or another
 * budget. No rule: decision `none`, which the agent treats as ask. Budgets are
 * checked by policy_reserve (ledger.ts).
 */
import type { Engine } from "../engine/interface.ts";
import { OperationError } from "../operation-error.ts";

export const AGENT_VERBS = ["send", "publish", "spend", "delete", "sign_up", "call", "book", "cancel", "submit", "renew", "other"] as const;
export type AgentVerb = typeof AGENT_VERBS[number];
export const RECIPIENT_CLASSES = ["self", "household", "known", "new"] as const;
export type RecipientClass = typeof RECIPIENT_CLASSES[number];
export const POLICY_DECISIONS = ["allow", "ask", "deny"] as const;
export type PolicyDecision = typeof POLICY_DECISIONS[number];
export const BUDGET_WINDOWS = ["day", "week", "month"] as const;
export type BudgetWindow = typeof BUDGET_WINDOWS[number];

export interface PolicyRule {
  id: number;
  verb: string;
  decision: PolicyDecision;
  merchant: string | null;
  recipient: RecipientClass | null;
  currency: string | null;
  max_amount: number | null;
  budget_window: BudgetWindow | null;
  budget_amount: number | null;
  enforce: boolean;
  member_id: string | null;
  note: string | null;
}

export interface PolicyQuestion {
  verb: AgentVerb;
  amount?: { value: number; currency: string };
  merchant?: string;
  to?: RecipientClass;
}

export interface PolicyAnswer {
  verb: AgentVerb;
  decision: PolicyDecision | "none";
  requires_approval: boolean;
  rule: { id: number; note: string | null } | null;
  reason: string;
  /** Budget rules that cover this action; policy_reserve checks and holds against them. */
  budgets: Array<{ rule_id: number; window: BudgetWindow; amount: number; currency: string; enforce: boolean }>;
}

export const isAgentVerb = (v: unknown): v is AgentVerb => typeof v === "string" && (AGENT_VERBS as readonly string[]).includes(v);
export const isRecipientClass = (v: unknown): v is RecipientClass => typeof v === "string" && (RECIPIENT_CLASSES as readonly string[]).includes(v);

export function parseAmount(tool: string, amount: unknown, currency: unknown): { value: number; currency: string } | undefined {
  if (amount === undefined || amount === null) return undefined;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 || amount > 1e12) {
    throw new OperationError("invalid_params", `${tool}: \`amount\` must be a non-negative number`, "Pass e.g. amount 60 with currency USD.");
  }
  if (typeof currency !== "string" || !/^[A-Za-z]{3}$/.test(currency)) {
    throw new OperationError("invalid_params", `${tool}: \`currency\` must be a three-letter code with an amount`, "Pass e.g. currency USD.");
  }
  return { value: Math.round(amount * 100) / 100, currency: currency.toUpperCase() };
}

const STRICT: Record<PolicyDecision, number> = { allow: 0, ask: 1, deny: 2 };
const norm = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();

function specificity(r: PolicyRule): number {
  return (r.member_id ? 8 : 0) + (r.merchant ? 4 : 0) + (r.recipient ? 2 : 0) + (r.verb !== "any" ? 1 : 0);
}

/** Live rules that apply to this caller (member-bound rules only to that member's credentials). */
export async function readRules(engine: Engine, member: string | null, all = false): Promise<PolicyRule[]> {
  const rows = await engine.query<PolicyRule & { max_amount: string | null; budget_amount: string | null }>(
    `SELECT id::int AS id, verb, decision, merchant, recipient, currency, max_amount::text AS max_amount,
            budget_window, budget_amount::text AS budget_amount, enforce, member_id, note
       FROM agent_policy_rules
      WHERE retired_at IS NULL AND ($1::boolean OR member_id IS NULL OR member_id = $2)
      ORDER BY id`,
    [all, member],
  );
  return rows.rows.map((r) => ({
    ...r,
    max_amount: r.max_amount === null ? null : Number(r.max_amount),
    budget_amount: r.budget_amount === null ? null : Number(r.budget_amount),
  }));
}

export function matchRules(rules: readonly PolicyRule[], q: PolicyQuestion): PolicyRule[] {
  return rules.filter((r) =>
    (r.verb === q.verb || r.verb === "any") &&
    (r.merchant === null || norm(r.merchant) === norm(q.merchant)) &&
    (r.recipient === null || r.recipient === q.to));
}

export function decide(rules: readonly PolicyRule[], q: PolicyQuestion): PolicyAnswer {
  const answer = decideAsStated(rules, q);
  if (answer.decision !== "allow") return answer;
  // Try every way to fill in what is missing: a detail changes the answer only through a rule that names it.
  const merchants = norm(q.merchant) ? [q.merchant] : [q.merchant, ...rules.flatMap((r) => r.merchant ?? [])];
  const recipients = q.to ? [q.to] : [q.to, ...RECIPIENT_CLASSES];
  const missing = new Set<string>();
  for (const merchant of merchants) for (const to of recipients) {
    const full = decideAsStated(rules, { ...q, merchant, to });
    if (full.decision === "allow" && full.budgets.every((b) => answer.budgets.some((x) => x.rule_id === b.rule_id))) continue;
    if (merchant !== q.merchant) missing.add("`merchant`");
    if (to !== q.to) missing.add("`to`");
  }
  if (missing.size === 0) return answer;
  return {
    ...answer, decision: "ask", requires_approval: true,
    reason: `${answer.reason} A stricter rule may apply: name ${[...missing].join(" and ")} and check again, or ask the user first.`,
  };
}

function decideAsStated(rules: readonly PolicyRule[], q: PolicyQuestion): PolicyAnswer {
  const matched = matchRules(rules, q);
  const budgets = matched
    .filter((r) => r.budget_window !== null && r.budget_amount !== null && r.currency !== null && (!q.amount || r.currency === q.amount.currency))
    .map((r) => ({ rule_id: r.id, window: r.budget_window!, amount: r.budget_amount!, currency: r.currency!, enforce: r.enforce }));
  // A rule with a budget decides like any other; its budget is checked on top by policy_reserve.
  const deciding = matched;
  if (deciding.length === 0) {
    return { verb: q.verb, decision: "none", requires_approval: true, rule: null, reason: "No rule covers this action: ask the user first.", budgets };
  }
  const top = Math.max(...deciding.map(specificity));
  const best = deciding.filter((r) => specificity(r) === top).sort((a, b) => STRICT[b.decision] - STRICT[a.decision] || a.id - b.id)[0]!;
  let decision = best.decision;
  let reason = `Rule ${best.id} says ${best.decision}.`;
  // A rule that names a currency (a cap or a budget) allows amounts in that currency only.
  if (decision === "allow" && q.amount && best.currency !== null && best.max_amount === null && best.currency !== q.amount.currency) {
    decision = "ask";
    reason = `Rule ${best.id} counts ${best.currency}, not ${q.amount.currency}: ask the user first.`;
  }
  if (decision === "allow" && q.amount && best.max_amount !== null) {
    if (best.currency !== q.amount.currency) {
      decision = "ask";
      reason = `Rule ${best.id} caps amounts in ${best.currency}, not ${q.amount.currency}: ask the user first.`;
    } else if (q.amount.value > best.max_amount) {
      decision = "ask";
      reason = `Rule ${best.id} allows up to ${best.max_amount} ${best.currency}; ${q.amount.value} is more: ask the user first.`;
    }
  }
  return { verb: q.verb, decision, requires_approval: decision !== "allow", rule: { id: best.id, note: best.note }, reason, budgets };
}

export async function checkPolicy(engine: Engine, member: string | null, q: PolicyQuestion): Promise<PolicyAnswer> {
  return decide(await readRules(engine, member), q);
}

/** Owner CLI: add a rule. */
export async function addRule(
  engine: Engine,
  r: Omit<PolicyRule, "id" | "note"> & { note?: string | null },
  by: string,
): Promise<number> {
  if (r.verb !== "any" && !isAgentVerb(r.verb)) throw new Error(`verb must be one of any, ${AGENT_VERBS.join(", ")}`);
  const row = await engine.query<{ id: number }>(
    `INSERT INTO agent_policy_rules (verb, decision, merchant, recipient, currency, max_amount, budget_window, budget_amount, enforce, member_id, note, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id::int AS id`,
    [r.verb, r.decision, r.merchant, r.recipient, r.currency, r.max_amount, r.budget_window, r.budget_amount, r.enforce, r.member_id, r.note ?? null, by],
  );
  return row.rows[0]!.id;
}

export async function retireRule(engine: Engine, id: number): Promise<boolean> {
  const r = await engine.query(`UPDATE agent_policy_rules SET retired_at = now() WHERE id = $1 AND retired_at IS NULL RETURNING id`, [id]);
  return r.rows.length > 0;
}
