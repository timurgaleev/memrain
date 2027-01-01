/**
 * The owner's agent action policy: before an outside action (send, spend,
 * publish, ...), an agent asks whether it may act, and the answer comes from
 * rules the owner wrote on the brain host (agent_policy_rules, migration 240).
 *
 * Matching: live rules for the verb (or `any`) that fit the action's merchant
 * and recipient when they name one, and apply to the caller (no member_id, or
 * the caller's member). The most specific rule wins (member, then merchant,
 * then recipient, then the verb itself before `any`); among equals the
 * strictest answer (deny > ask > an allow that asks each time > allow). An
 * amount over a rule's max_amount turns allow into ask, and so does a merchant
 * or recipient the agent left out when naming it could bring a stricter answer
 * or another budget. An allow for money or an account (APPROVAL_VERBS), and for
 * any action that names an amount above zero, still asks the user each time,
 * unless the owner's rule says approval `none` or its own cap or budget is
 * enough (asksEachTime). A rule with a cap or a budget asks while no amount is
 * named.
 *
 * No rule about the action: decision `none`, ask first. No rule at all for this
 * caller: `none` as well, but the app's own approvals decide. Budgets are
 * checked by policy_check and policy_reserve (ledger.ts).
 *
 * A new rule takes the place of the one it restates (addRule): the same verb,
 * merchant, recipient and member. Only the owner adds or retires rules.
 */
import type { Engine } from "../engine/interface.ts";
import { OperationError } from "../operation-error.ts";

export const AGENT_VERBS = ["send", "publish", "spend", "delete", "sign_up", "call", "book", "cancel", "dispute", "submit", "return", "use", "renew", "remind", "other"] as const;
export type AgentVerb = typeof AGENT_VERBS[number];
/** Actions that touch money or an account: an allow asks the user each time unless its rule says approval `none`. */
const APPROVAL_VERBS: readonly AgentVerb[] = ["spend", "cancel", "sign_up", "dispute", "renew", "book"];
/** Of these a cap or budget in the rule is not enough to go without asking. */
const ALWAYS_ASKED: readonly AgentVerb[] = ["spend", "cancel", "sign_up", "dispute"];
const limited = (r: PolicyRule): boolean => r.max_amount !== null || r.budget_amount !== null;
/** Whether an allow still asks the user each time. The verb is the app's own word, so an amount asks whatever it is called. */
const asksEachTime = (r: PolicyRule, verb: AgentVerb, amount: boolean): boolean =>
  r.approval !== "none" && (ALWAYS_ASKED.includes(verb) || (!limited(r) && (amount || APPROVAL_VERBS.includes(verb))));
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
  /** `default` asks each time for APPROVAL_VERBS; `none` lets the agent act without asking. Only an allow reads it. */
  approval: "default" | "none";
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
  if (typeof currency !== "string" || !/^[A-Z]{3}$/i.test(currency)) {
    throw new OperationError("invalid_params", `${tool}: \`currency\` must be a three-letter code with an amount`, "Pass e.g. currency USD.");
  }
  return { value: Math.round(amount * 100) / 100, currency: currency.toUpperCase() };
}

/** The lock of everything that reads or changes what a budget has left. */
export const BUDGET_LOCK = "memrain:agent-budget";

const STRICT: Record<PolicyDecision, number> = { allow: 0, ask: 1, deny: 2 };
const norm = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();

function specificity(r: PolicyRule): number {
  return (r.member_id ? 8 : 0) + (r.merchant ? 4 : 0) + (r.recipient ? 2 : 0) + (r.verb !== "any" ? 1 : 0);
}

/** Of two rules that both match, the one that answers comes first. */
const inOrder = (a: PolicyRule, b: PolicyRule): number =>
  specificity(b) - specificity(a) || STRICT[b.decision] - STRICT[a.decision] || Number(a.approval === "none") - Number(b.approval === "none") || a.id - b.id;

/** Live rules that apply to this caller (member-bound rules only to that member's credentials). */
export async function readRules(engine: Engine, member: string | null, all = false): Promise<PolicyRule[]> {
  const rows = await engine.query<PolicyRule & { max_amount: string | null; budget_amount: string | null }>(
    `SELECT id::int AS id, verb, decision, merchant, recipient, currency, max_amount::text AS max_amount,
            budget_window, budget_amount::text AS budget_amount, enforce, member_id, note, approval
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

/** How long a changed rule is pointed out at session start. */
const CHANGE_NOTICE_DAYS = 7;

/**
 * What a session starts with when the owner set rules for this caller: how many
 * and, for a week, when they last changed. Null without a rule. The rules
 * themselves are read with policy_check.
 */
export async function policyNotice(engine: Engine, member: string | null, now: Date = new Date()): Promise<{ rules: number; changed: string | null; text: string } | null> {
  const r = (await engine.query<{ rules: number; changed: string | null }>(
    // scope: counts of the household's rules and the caller's own, as readRules
    `SELECT count(*) FILTER (WHERE retired_at IS NULL)::int AS rules,
            (max(GREATEST(created_at, retired_at)) FILTER (WHERE GREATEST(created_at, retired_at) > $2))::date::text AS changed
       FROM agent_policy_rules WHERE member_id IS NULL OR member_id = $1`,
    [member, new Date(now.getTime() - CHANGE_NOTICE_DAYS * 86_400_000)],
  )).rows[0];
  if (!r || r.rules === 0) return null;
  const changed = r.changed ? ` They changed on ${r.changed}: do not rely on an earlier answer.` : "";
  return {
    rules: r.rules, changed: r.changed,
    text: `The owner set ${r.rules === 1 ? "1 rule" : `${r.rules} rules`} for what agents may do outside the brain.${changed} Before you send, publish, spend, book, cancel or delete anything for the user, call policy_check and do what it answers (request_tools pack "agent" if you do not see it).`,
  };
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
    if (full.decision === "allow" && full.requires_approval === answer.requires_approval && full.budgets.every((b) => answer.budgets.some((x) => x.rule_id === b.rule_id))) continue;
    if (merchant !== q.merchant) missing.add("`merchant`");
    if (to !== q.to) missing.add("`to`");
  }
  if (missing.size === 0) {
    // A shop is known by the name the app gives, so the ones the owner closed are named too.
    const open = norm(q.merchant) && rules.some((r) => r.id === answer.rule?.id && r.merchant === null);
    const never = open ? rules.flatMap((r) => r.merchant !== null && r.decision === "deny" && decideAsStated(rules, { ...q, merchant: r.merchant }).decision === "deny" ? [r.merchant] : []) : [];
    return never.length === 0 ? answer : { ...answer, reason: `${answer.reason} Never at ${[...new Set(never)].join(", ")}: if this is one of them under another name, do not act.` };
  }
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
  // A rule with a budget decides like any other; its budget is checked on top (ledger.ts).
  const best = matched.sort(inOrder)[0];
  if (best === undefined) {
    return rules.length === 0
      ? { verb: q.verb, decision: "none", requires_approval: false, rule: null, reason: "No agent policy is set: follow your app's own approvals.", budgets }
      : { verb: q.verb, decision: "none", requires_approval: true, rule: null, reason: "No rule covers this action: ask the user first.", budgets };
  }
  let decision = best.decision;
  let reason = `Rule ${best.id} says ${best.decision}.`;
  if (decision === "allow" && !q.amount && limited(best)) {
    decision = "ask";
    reason = `Rule ${best.id} has a limit and the amount is missing: name \`amount\` (0 if it costs nothing) and \`currency\` and check again, or ask the user first.`;
  }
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
  const eachTime = decision === "allow" && asksEachTime(best, q.verb, (q.amount?.value ?? 0) > 0);
  if (eachTime) reason = `${reason} The user still confirms it each time: ask before you act.`;
  return { verb: q.verb, decision, requires_approval: decision !== "allow" || eachTime, rule: { id: best.id, note: best.note }, reason, budgets };
}

/** Every action the rule is about is also covered by `by`. */
const covers = (by: PolicyRule, rule: PolicyRule): boolean =>
  (by.verb === "any" || by.verb === rule.verb) && (by.merchant === null || norm(by.merchant) === norm(rule.merchant))
  && (by.recipient === null || by.recipient === rule.recipient) && (by.member_id === null || by.member_id === rule.member_id);

/** Some action falls under both rules. */
const meets = (a: PolicyRule, b: PolicyRule): boolean =>
  (a.verb === "any" || b.verb === "any" || a.verb === b.verb) && (!a.merchant || !b.merchant || norm(a.merchant) === norm(b.merchant))
  && (!a.recipient || !b.recipient || a.recipient === b.recipient) && (!a.member_id || !b.member_id || a.member_id === b.member_id);

/**
 * Whether `rule` says the same thing as `old` with another answer or amount: the same verb, merchant, recipient and
 * member. A limit the new rule says nothing about is not taken away in passing: a budget it does not repeat (same
 * window and currency), or a cap per action under a new allow without one. Then both stay.
 */
function restates(rule: PolicyRule, old: PolicyRule): boolean {
  if (!covers(old, rule) || !covers(rule, old)) return false;
  const sameCurrency = old.currency === rule.currency;
  if (old.budget_window !== null && !(rule.budget_window === old.budget_window && sameCurrency)) return false;
  return old.decision !== "allow" || old.max_amount === null || rule.decision !== "allow" || (rule.max_amount !== null && sameCurrency);
}

/** The rule that always answers before `rule`, so that it never decides; undefined when it decides something. */
export const silencedBy = (rule: PolicyRule, rules: readonly PolicyRule[]): PolicyRule | undefined =>
  rules.find((o) => o.id !== rule.id && covers(o, rule) && inOrder(o, rule) < 0);

/** One rule in words, for the owner. */
export function describeRule(r: PolicyRule): string {
  const asks = r.decision !== "allow" ? ""
    : r.approval === "none" ? (r.verb === "any" || (APPROVAL_VERBS as readonly string[]).includes(r.verb) ? ", without asking" : "")
    : r.verb === "any" ? ", asking you each time for money and accounts"
    : asksEachTime(r, r.verb as AgentVerb, false) ? ", asking you each time" : limited(r) ? "" : ", asking you if it costs money";
  return `${r.decision} ${r.verb}${r.merchant ? ` at ${r.merchant}` : ""}${r.recipient ? ` to ${r.recipient}` : ""}`
    + `${r.max_amount !== null ? ` up to ${r.max_amount} ${r.currency}` : ""}${r.budget_window ? ` within ${r.budget_amount} ${r.currency} a ${r.budget_window}${r.enforce ? " (enforced)" : ""}` : ""}`
    + `${r.member_id ? ` for member ${r.member_id}` : ""}${asks}`;
}

export type NewRule = Omit<PolicyRule, "id" | "note"> & { note?: string | null };

export interface PlacedRule {
  id: number;
  rule: PolicyRule;
  /** Rules the new one took the place of; they are retired. */
  replaced: PolicyRule[];
  /** Rules that stay and answer before the new one where both apply. */
  first: PolicyRule[];
  /** The one of `first` that answers everywhere, so the new rule decides nothing; null when it decides something. */
  silenced_by: PolicyRule | null;
  /** Rules that stay but no longer decide anything, because the new one comes first. A budget they carry still counts. */
  silences: PolicyRule[];
}

/** Stores one rule as it is given; what it replaces is for the caller. */
export async function addedRule(tx: Engine, r: NewRule, by: string): Promise<PolicyRule> {
  const id = (await tx.query<{ id: number }>(
    `INSERT INTO agent_policy_rules (verb, decision, merchant, recipient, currency, max_amount, budget_window, budget_amount, enforce, member_id, note, approval, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id::int AS id`,
    [r.verb, r.decision, r.merchant, r.recipient, r.currency, r.max_amount, r.budget_window, r.budget_amount, r.enforce, r.member_id, r.note ?? null, r.approval, by],
  )).rows[0]!.id;
  return { ...r, id, note: r.note ?? null };
}

/** The owner adds a rule. It takes the place of every live rule it restates, in one transaction. */
export async function addRule(engine: Engine, r: NewRule, by: string): Promise<PlacedRule> {
  if (r.verb !== "any" && !isAgentVerb(r.verb)) throw new Error(`verb must be one of any, ${AGENT_VERBS.join(", ")}`);
  return engine.transaction(async (tx) => {
    // The lock policy_reserve takes: a hold is checked against the rules before or after the change, never between.
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [BUDGET_LOCK]);
    const before = await readRules(tx, null, true);
    const rule = await addedRule(tx, r, by);
    const replaced = before.filter((old) => restates(rule, old));
    if (replaced.length > 0) await tx.query(`UPDATE agent_policy_rules SET retired_at = now() WHERE id = ANY($1::bigint[])`, [replaced.map((o) => o.id)]);
    const kept = before.filter((old) => !replaced.includes(old));
    return {
      id: rule.id, rule, replaced, first: kept.filter((o) => meets(o, rule) && inOrder(o, rule) < 0), silenced_by: silencedBy(rule, kept) ?? null,
      silences: kept.filter((o) => silencedBy(o, [rule]) !== undefined && silencedBy(o, kept) === undefined),
    };
  });
}

export async function retireRule(engine: Engine, id: number): Promise<boolean> {
  const r = await engine.query(`UPDATE agent_policy_rules SET retired_at = now() WHERE id = $1 AND retired_at IS NULL RETURNING id`, [id]);
  return r.rows.length > 0;
}
