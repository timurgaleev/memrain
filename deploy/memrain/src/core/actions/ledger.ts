/**
 * The ledger of outside actions agents took for the owner (agent_actions,
 * migration 240), and the budget hold that comes before a spend.
 *
 *   policy_reserve  checks the policy (policy.ts) and the day/week/month
 *                   budgets that cover the action, then holds the amount for
 *                   24 hours, in one transaction under one advisory lock, so
 *                   two agents can never both take the last of a budget. A
 *                   deny holds nothing; a spent budget turns the answer into
 *                   ask, or refuses when the owner set the rule to enforce.
 *   log_action      records an action, or settles a hold (action_id).
 *                   Amounts need evidence (a page slug the caller can read)
 *                   or estimated: true. A request_id replays the same call.
 *   ledger          totals for a window: minutes saved (confirmed vs
 *                   estimated) and money spent and saved per currency, split
 *                   by claim basis, plus live holds; or the entries.
 *
 * Who reads what: the owner (and the host CLI) every action in its read
 * sources; any other credential only the actions of its own member, or its
 * own principal when it is bound to no member. Nothing here calls a model.
 */
import { randomBytes } from "node:crypto";
import type { Engine } from "../engine/interface.ts";
import { OperationError } from "../operation-error.ts";
import { andSourceScope } from "../source-scope.ts";
import { andFolderPage } from "../folder-access.ts";
import { liveEndpointSql } from "../links.ts";
import { decide, readRules, type AgentVerb, type BudgetWindow, type PolicyAnswer, type RecipientClass } from "./policy.ts";

export const ACTION_STATUSES = ["proposed", "done", "failed", "cancelled"] as const;
export type ActionStatus = typeof ACTION_STATUSES[number] | "reserved";
export const SAVED_PERIODS = ["once", "monthly", "yearly"] as const;
export const HOLD_TTL_MS = 24 * 3600_000;
const BUDGET_LOCK = "memrain:agent-budget";

export interface LedgerCaller {
  principal: string;
  member: string | null;
  /** Owner or host CLI: reads every action in `readSources`. */
  owner: boolean;
  readSources: string[] | undefined;
  writeSource: string;
}

const newActionId = () => `act_${randomBytes(12).toString("hex")}`;

function windowStart(w: BudgetWindow, now: Date): Date {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (w === "week") d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  if (w === "month") d.setUTCDate(1);
  return d;
}

/** SQL + params limiting agent_actions (alias a) to what the caller may read. */
function readerScope(caller: LedgerCaller, params: unknown[]): string {
  let sql = andSourceScope("a.source_id", caller.readSources, params);
  if (!caller.owner) {
    if (caller.member !== null) {
      params.push(caller.member);
      sql += ` AND a.member_id = $${params.length}`;
    } else {
      params.push(caller.principal);
      sql += ` AND a.principal = $${params.length} AND a.member_id IS NULL`;
    }
  }
  return sql;
}

export interface BudgetUse { rule_id: number; window: BudgetWindow; amount: number; currency: string; enforce: boolean; used: number; held: number; left: number }

/** How much of each covering budget is spent or held now. A member rule counts that member's actions only. */
async function budgetUse(engine: Engine, verb: AgentVerb, budgets: PolicyAnswer["budgets"], member: string | null, now: Date): Promise<BudgetUse[]> {
  const out: BudgetUse[] = [];
  for (const b of budgets) {
    const rule = (await engine.query<{ member_id: string | null; verb: string; merchant: string | null }>(`SELECT member_id, verb, merchant FROM agent_policy_rules WHERE id = $1`, [b.rule_id])).rows[0];
    const params: unknown[] = [b.currency, windowStart(b.window, now).toISOString(), now.toISOString()];
    let scope = "";
    if (rule?.verb !== "any") {
      params.push(verb);
      scope += ` AND verb = $${params.length}`;
    }
    if (rule?.member_id) {
      params.push(rule.member_id ?? member);
      scope += ` AND member_id = $${params.length}`;
    }
    // A merchant rule's budget counts that merchant's actions only. (Recipients are not stored on actions, so a
    // recipient-scoped budget counts every recipient: stricter, never looser.)
    if (rule?.merchant) {
      params.push(rule.merchant.trim().toLowerCase());
      scope += ` AND lower(btrim(counterparty)) = $${params.length}`;
    }
    const r = (await engine.query<{ used: string; held: string }>(
      // scope: operator-only budget totals across the brain (or one member) for the owner's rule; sums, no row text
      `SELECT COALESCE(sum(spent) FILTER (WHERE status = 'done' AND happened_at >= $2::timestamptz), 0)::text AS used,
              COALESCE(sum(hold_amount) FILTER (WHERE status = 'reserved' AND hold_expires_at > $3::timestamptz), 0)::text AS held
         FROM agent_actions WHERE currency = $1${scope}`,
      params,
    )).rows[0]!;
    const used = Number(r.used);
    const held = Number(r.held);
    out.push({ ...b, used, held, left: Math.max(0, Math.round((b.amount - used - held) * 100) / 100) });
  }
  return out;
}

export interface ReserveInput {
  verb: AgentVerb;
  amount: { value: number; currency: string };
  summary: string;
  merchant?: string;
  to?: RecipientClass;
  harness?: string;
  request_id?: string;
}

export interface ReserveResult {
  policy: PolicyAnswer;
  budgets: BudgetUse[];
  reserved: { action_id: string; amount: number; currency: string; expires_at: string } | null;
  replayed?: boolean;
  /** On a replay: the action the first call created, as it stands now (settled or not). */
  action?: { action_id: string; status: string };
}

export async function policyReserve(engine: Engine, caller: LedgerCaller, input: ReserveInput, now = new Date()): Promise<ReserveResult> {
  return engine.transaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [BUDGET_LOCK]);
    if (input.request_id) {
      const prior = (await tx.query<{ action_id: string; status: string; hold_amount: string | null; currency: string | null; hold_expires_at: string | null }>(
        // scope: upstream the caller's own earlier request, keyed by its principal and member
        `SELECT action_id, status, hold_amount::text AS hold_amount, currency, hold_expires_at::text AS hold_expires_at FROM agent_actions
          WHERE principal = $1 AND request_id = $2 AND member_id IS NOT DISTINCT FROM $3`,
        [caller.principal, input.request_id, caller.member],
      )).rows[0];
      if (prior) {
        const policy = decide(await readRules(tx, caller.member), { verb: input.verb, amount: input.amount, ...(input.merchant ? { merchant: input.merchant } : {}), ...(input.to ? { to: input.to } : {}) });
        return {
          policy,
          budgets: await budgetUse(tx, input.verb, policy.budgets, caller.member, now),
          reserved: prior.hold_amount === null ? null : { action_id: prior.action_id, amount: Number(prior.hold_amount), currency: prior.currency!, expires_at: new Date(prior.hold_expires_at!).toISOString() },
          replayed: true,
          action: { action_id: prior.action_id, status: prior.status },
        };
      }
    }
    const policy = decide(await readRules(tx, caller.member), { verb: input.verb, amount: input.amount, ...(input.merchant ? { merchant: input.merchant } : {}), ...(input.to ? { to: input.to } : {}) });
    const budgets = await budgetUse(tx, input.verb, policy.budgets, caller.member, now);
    if (policy.decision === "deny") return { policy, budgets, reserved: null };
    const short = budgets.filter((b) => b.left < input.amount.value);
    if (short.length > 0) {
      if (short.some((b) => b.enforce)) {
        const b = short.find((x) => x.enforce)!;
        throw new OperationError("budget_exhausted", `policy_reserve: the ${b.window} budget of rule ${b.rule_id} has ${b.left} ${b.currency} left, less than ${input.amount.value}; nothing was held`, "Ask the user; only the owner can raise the budget (memrain policy on the brain host).");
      }
      const b = short[0]!;
      policy.decision = "ask";
      policy.requires_approval = true;
      policy.reason = `${policy.reason} The ${b.window} budget of rule ${b.rule_id} has ${b.left} ${b.currency} left: ask the user first.`;
    }
    const actionId = newActionId();
    const expires = new Date(now.getTime() + HOLD_TTL_MS);
    await tx.query(
      `INSERT INTO agent_actions (action_id, request_id, principal, member_id, source_id, verb, status, summary, counterparty, harness, currency, hold_amount, hold_expires_at, rule_id, approval_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'reserved', $7, $8, $9, $10, $11, $12, $13, $14)`,
      [actionId, input.request_id ?? null, caller.principal, caller.member, caller.writeSource, input.verb, input.summary, input.merchant ?? null, input.harness ?? null,
        input.amount.currency, input.amount.value, expires.toISOString(), policy.rule?.id ?? null, policy.decision === "allow" ? "policy" : "none"],
    );
    for (const b of budgets) {
      b.held += input.amount.value;
      b.left = Math.max(0, Math.round((b.left - input.amount.value) * 100) / 100);
    }
    return { policy, budgets, reserved: { action_id: actionId, amount: input.amount.value, currency: input.amount.currency, expires_at: expires.toISOString() } };
  });
}

export interface LogInput {
  verb: AgentVerb;
  summary?: string;
  status?: typeof ACTION_STATUSES[number];
  counterparty?: string;
  harness?: string;
  currency?: string;
  spent?: number;
  saved?: number;
  saved_period?: typeof SAVED_PERIODS[number];
  estimated?: boolean;
  minutes_saved?: number;
  evidence?: string[];
  action_id?: string;
  request_id?: string;
  approved_by_owner?: boolean;
}

const money = (tool: string, field: string, v: number | undefined) => {
  if (v === undefined) return null;
  if (!Number.isFinite(v) || v < 0 || v > 1e12) throw new OperationError("invalid_params", `${tool}: \`${field}\` must be a non-negative number`, "Pass the amount as a number.");
  return Math.round(v * 100) / 100;
};

/**
 * Evidence refs that are page slugs the caller can read: in its sources, passing every folder rule by the page's
 * place and everything it was built from, and not archived or quarantined, so the flag tells nothing about a page
 * the caller could not open.
 */
async function readableEvidence(engine: Engine, refs: string[], readSources: string[] | undefined): Promise<string[]> {
  if (refs.length === 0) return [];
  const params: unknown[] = [refs];
  const scope = andSourceScope("p.source_id", readSources, params);
  const r = await engine.query<{ slug: string }>(
    // scope: upstream andSourceScope over the caller's read sources; slugs only
    `SELECT DISTINCT p.slug FROM pages p WHERE p.slug = ANY($1::text[]) AND p.deleted_at IS NULL${scope}${andFolderPage("p.slug")} AND ${liveEndpointSql("p.slug")}`, params);
  return r.rows.map((x) => x.slug);
}

export async function logAction(engine: Engine, caller: LedgerCaller, input: LogInput): Promise<Record<string, unknown>> {
  const tool = "log_action";
  const spent = money(tool, "spent", input.spent);
  const saved = money(tool, "saved", input.saved);
  const hasMoney = spent !== null || saved !== null;
  const currency = input.currency === undefined ? null : input.currency.toUpperCase();
  if (hasMoney && (currency === null || !/^[A-Z]{3}$/.test(currency))) throw new OperationError("invalid_params", `${tool}: an amount needs a three-letter \`currency\``, "Pass e.g. currency USD.");
  if ((saved === null) !== (input.saved_period === undefined)) throw new OperationError("invalid_params", `${tool}: \`saved\` goes with \`saved_period\` (once, monthly or yearly), never annualized`, "Pass both, or neither.");
  const refs = (input.evidence ?? []).map((e) => e.trim()).filter(Boolean).slice(0, 10);
  const evidenced = await readableEvidence(engine, refs, caller.readSources);
  if (hasMoney && evidenced.length === 0 && input.estimated !== true) {
    throw new OperationError("invalid_params", `${tool}: an amount needs evidence (a page slug you can read) or estimated: true`, "Cite the receipt or confirmation page, or mark the amount estimated.");
  }
  const basis = !hasMoney && input.minutes_saved === undefined ? "none" : evidenced.length > 0 ? "evidenced" : "estimated";
  const evidence = refs.map((ref) => ({ ref, readable: evidenced.includes(ref) }));
  const minutes = input.minutes_saved === undefined ? null : Math.round(input.minutes_saved);
  if (minutes !== null && (!Number.isFinite(minutes) || minutes < 0 || minutes > 100000)) throw new OperationError("invalid_params", `${tool}: \`minutes_saved\` must be 0 to 100000`, "Pass whole minutes.");
  const status = input.status ?? "done";

  if (input.action_id) {
    // Settle a hold, or move a proposed action on: only the principal (and member) that made it, once, under the
    // budget lock, so a settle and a concurrent reserve see one consistent budget.
    const actionId = input.action_id;
    return engine.transaction(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [BUDGET_LOCK]);
      const row = (await tx.query<{ status: string; hold_amount: string | null; currency: string | null; verb: string; counterparty: string | null }>(
        // scope: upstream only an action this principal and member made
        `SELECT status, hold_amount::text AS hold_amount, currency, verb, counterparty FROM agent_actions
          WHERE action_id = $1 AND principal = $2 AND member_id IS NOT DISTINCT FROM $3 FOR UPDATE`,
        [actionId, caller.principal, caller.member])).rows[0];
      if (!row) throw new OperationError("not_found", `${tool}: no action ${actionId} made by this credential`, "Pass the action_id policy_reserve or log_action returned to you.");
      if (row.status !== "reserved" && row.status !== "proposed") throw new OperationError("conflict", `${tool}: action ${actionId} is already ${row.status}`, "Log a new action instead.");
      if (row.verb !== input.verb) throw new OperationError("invalid_params", `${tool}: action ${actionId} was reserved for ${row.verb}`, `Pass verb ${row.verb}.`);
      // The merchant a hold was checked against stays the merchant it is spent at.
      const norm = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();
      if (row.status === "reserved" && row.counterparty !== null && input.counterparty !== undefined && norm(input.counterparty) !== norm(row.counterparty)) {
        throw new OperationError("invalid_params", `${tool}: action ${actionId} was held for ${row.counterparty}`, "Log a spend at another merchant as a new action (policy_reserve first).");
      }
      if (row.currency !== null && currency !== null && currency !== row.currency) {
        throw new OperationError("invalid_params", `${tool}: action ${actionId} was held in ${row.currency}`, `Report the amount in ${row.currency}, or log a new action.`);
      }
      const held = row.hold_amount === null ? null : Number(row.hold_amount);
      // A settled hold with no amount records the held amount, as an estimate.
      const settledSpent = spent ?? (status === "done" && held !== null ? held : null);
      const settledBasis = spent === null && settledSpent !== null ? "estimated" : basis;
      const cur = currency ?? row.currency;
      const done = await tx.query(
        `UPDATE agent_actions SET status = $3, summary = COALESCE($4, summary), counterparty = COALESCE($5, counterparty), currency = $6,
                spent = $7, saved = $8, saved_period = $9, claim_basis = $10, minutes_saved = $11, evidence = $12::text::jsonb,
                hold_amount = NULL, hold_expires_at = NULL, happened_at = now(), updated_at = now(),
                approval_by = CASE WHEN $13::boolean THEN 'owner' ELSE approval_by END
          WHERE action_id = $1 AND principal = $2 AND status IN ('reserved', 'proposed') RETURNING id`,
        [actionId, caller.principal, status, input.summary?.slice(0, 200) ?? null, input.counterparty?.slice(0, 200) ?? null,
          settledSpent === null && saved === null ? null : cur, settledSpent, saved, input.saved_period ?? null, settledBasis, minutes, JSON.stringify(evidence), input.approved_by_owner === true],
      );
      if (done.rows.length === 0) throw new OperationError("conflict", `${tool}: action ${actionId} was settled meanwhile`, "Read it with ledger {action_id} instead of settling again.");
      // What happened is recorded as reported; spending past the hold is said, never hidden.
      const over = held !== null && settledSpent !== null && settledSpent > held ? Math.round((settledSpent - held) * 100) / 100 : 0;
      return { ok: true, action_id: actionId, status, claim_basis: settledBasis, evidence, settled_hold: held, ...(over > 0 ? { exceeded_hold_by: over, note: "spent more than was held: the budget was checked for the held amount only" } : {}) };
    });
  }

  if (!input.summary?.trim()) throw new OperationError("invalid_params", `${tool}: \`summary\` is required for a new action`, "Say what was done, at most 200 characters.");
  if (input.request_id) {
    const prior = (await engine.query<{ action_id: string; status: string }>(
      // scope: upstream the caller's own earlier request, keyed by its principal and member
      `SELECT action_id, status FROM agent_actions WHERE principal = $1 AND request_id = $2 AND member_id IS NOT DISTINCT FROM $3`,
      [caller.principal, input.request_id, caller.member])).rows[0];
    if (prior) return { ok: true, action_id: prior.action_id, status: prior.status, replayed: true };
  }
  const actionId = newActionId();
  await engine.query(
    `INSERT INTO agent_actions (action_id, request_id, principal, member_id, source_id, verb, status, summary, counterparty, harness, currency, spent, saved, saved_period, claim_basis, minutes_saved, evidence, approval_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::text::jsonb, $18)`,
    [actionId, input.request_id ?? null, caller.principal, caller.member, caller.writeSource, input.verb, status, input.summary.trim().slice(0, 200),
      input.counterparty?.slice(0, 200) ?? null, input.harness?.slice(0, 100) ?? null, hasMoney ? currency : null, spent, saved, input.saved_period ?? null,
      basis, minutes, JSON.stringify(evidence), input.approved_by_owner === true ? "owner" : "none"],
  );
  return { ok: true, action_id: actionId, status, claim_basis: basis, evidence };
}

export interface LedgerTotals {
  since: string;
  actions: number;
  by_verb: Record<string, number>;
  minutes_saved: { confirmed: number; estimated: number };
  money: Array<{ currency: string; spent: Record<string, number>; saved: Record<string, Record<string, number>> }>;
  holds: Array<{ currency: string; amount: number; count: number }>;
}

export async function ledgerTotals(engine: Engine, caller: LedgerCaller, since: Date, now = new Date()): Promise<LedgerTotals> {
  const params: unknown[] = [since.toISOString()];
  const scope = readerScope(caller, params);
  const rows = (await engine.query<{ verb: string; status: string; currency: string | null; spent: string | null; saved: string | null; saved_period: string | null; claim_basis: string; minutes_saved: number | null }>(
    // scope: upstream readerScope applies the caller's source scope and member
    `SELECT a.verb, a.status, a.currency, a.spent::text AS spent, a.saved::text AS saved, a.saved_period, a.claim_basis, a.minutes_saved
       FROM agent_actions a WHERE a.status = 'done' AND a.happened_at >= $1::timestamptz${scope}`,
    params,
  )).rows;
  const byVerb: Record<string, number> = {};
  const minutes = { confirmed: 0, estimated: 0 };
  const money = new Map<string, { spent: Record<string, number>; saved: Record<string, Record<string, number>> }>();
  const add = (o: Record<string, number>, k: string, v: number) => { o[k] = Math.round(((o[k] ?? 0) + v) * 100) / 100; };
  for (const r of rows) {
    byVerb[r.verb] = (byVerb[r.verb] ?? 0) + 1;
    if (r.minutes_saved !== null) minutes[r.claim_basis === "confirmed" ? "confirmed" : "estimated"] += r.minutes_saved;
    if (r.currency) {
      const m = money.get(r.currency) ?? { spent: {}, saved: {} };
      if (r.spent !== null) add(m.spent, r.claim_basis, Number(r.spent));
      if (r.saved !== null) add(m.saved[r.saved_period!] ??= {}, r.claim_basis, Number(r.saved));
      money.set(r.currency, m);
    }
  }
  const hp: unknown[] = [now.toISOString()];
  const hs = readerScope(caller, hp);
  const holds = (await engine.query<{ currency: string; amount: string; n: number }>(
    // scope: upstream readerScope applies the caller's source scope and member
    `SELECT a.currency, sum(a.hold_amount)::text AS amount, count(*)::int AS n FROM agent_actions a
      WHERE a.status = 'reserved' AND a.hold_expires_at > $1::timestamptz${hs} GROUP BY a.currency ORDER BY a.currency`, hp)).rows;
  return {
    since: since.toISOString(),
    actions: rows.length,
    by_verb: byVerb,
    minutes_saved: minutes,
    money: [...money.entries()].sort().map(([currency, m]) => ({ currency, ...m })),
    holds: holds.map((h) => ({ currency: h.currency, amount: Number(h.amount), count: h.n })),
  };
}

export async function ledgerEntries(
  engine: Engine,
  caller: LedgerCaller,
  opts: { since: Date; verb?: string; status?: string; limit: number; actionId?: string; requestId?: string },
): Promise<Array<Record<string, unknown>>> {
  const params: unknown[] = [];
  let where: string;
  if (opts.actionId) {
    params.push(opts.actionId);
    where = "a.action_id = $1";
  } else if (opts.requestId) {
    params.push(caller.principal, opts.requestId);
    where = "a.principal = $1 AND a.request_id = $2";
  } else {
    params.push(opts.since.toISOString());
    where = "a.happened_at >= $1::timestamptz";
    if (opts.verb) { params.push(opts.verb); where += ` AND a.verb = $${params.length}`; }
    if (opts.status) { params.push(opts.status); where += ` AND a.status = $${params.length}`; }
  }
  const scope = readerScope(caller, params);
  params.push(opts.limit);
  const rows = await engine.query<Record<string, unknown>>(
    // scope: upstream readerScope applies the caller's source scope and member
    `SELECT a.action_id, a.verb, a.status, a.summary, a.counterparty, a.harness, a.currency, a.spent::float8 AS spent, a.saved::float8 AS saved,
            a.saved_period, a.claim_basis, a.minutes_saved, a.evidence, a.approval_by, a.rule_id::int AS rule_id,
            a.hold_amount::float8 AS hold_amount, a.hold_expires_at::text AS hold_expires_at, a.happened_at::text AS happened_at
       FROM agent_actions a WHERE ${where}${scope} ORDER BY a.happened_at DESC, a.id DESC LIMIT $${params.length}`,
    params,
  );
  return rows.rows;
}

/** Owner CLI: mark an action's amounts and minutes as confirmed by the owner. */
export async function confirmAction(engine: Engine, actionId: string): Promise<boolean> {
  const r = await engine.query(
    `UPDATE agent_actions SET claim_basis = 'confirmed', approval_by = CASE WHEN approval_by = 'none' THEN 'owner' ELSE approval_by END, updated_at = now()
      WHERE action_id = $1 AND status = 'done' AND claim_basis <> 'none' RETURNING id`, [actionId]);
  return r.rows.length > 0;
}

export function parseSinceDays(raw: unknown, tool: string, now = new Date()): Date {
  if (raw === undefined || raw === null) return new Date(now.getTime() - 30 * 86_400_000);
  if (typeof raw === "string") {
    const m = /^(\d{1,4})d$/.exec(raw.trim());
    if (m) return new Date(now.getTime() - Number(m[1]) * 86_400_000);
    const t = Date.parse(raw);
    if (Number.isFinite(t) && now.getTime() - t <= 3660 * 86_400_000) return new Date(t);
  }
  throw new OperationError("invalid_params", `${tool}: \`since\` must be a number of days like 30d, or an ISO date`, "Pass e.g. 30d.");
}
