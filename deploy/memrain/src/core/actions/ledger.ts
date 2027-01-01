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
 *                   or estimated: true. A request_id replays the same call;
 *                   with another content it is refused. A full refund is
 *                   status reversed; any other correction is a new action that
 *                   supersedes the old one. Either way the old one stays on
 *                   file and counts nothing.
 *   ledger          totals for a window: minutes saved (confirmed vs
 *                   estimated) and money spent and saved per currency, split
 *                   by claim basis, by counterparty, plus live and expired
 *                   holds; or the entries.
 *
 * Minutes are an estimate until the owner repeats their number on the brain
 * host (confirmAction); no tool an agent reaches can confirm them.
 *
 * Who reads what: the owner (and the host CLI) every action in its read
 * sources; any other credential only the actions of its own member, or its
 * own principal when it is bound to no member. Nothing here calls a model.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Engine } from "../engine/interface.ts";
import { OperationError } from "../operation-error.ts";
import { andSourceScope } from "../source-scope.ts";
import { andFolderPage } from "../folder-access.ts";
import { liveEndpointSql } from "../links.ts";
import { BUDGET_LOCK, decide, readRules, type AgentVerb, type BudgetWindow, type PolicyAnswer, type PolicyQuestion, type PolicyRule, type RecipientClass } from "./policy.ts";

export const ACTION_STATUSES = ["proposed", "done", "failed", "cancelled", "reversed"] as const;
export type ActionStatus = typeof ACTION_STATUSES[number] | "reserved";
export const SAVED_PERIODS = ["once", "monthly", "yearly"] as const;
export const HOLD_TTL_MS = 24 * 3600_000;
/** The most minutes one action may claim (8 hours). */
export const MAX_MINUTES_SAVED = 480;
/** Counterparties named in the totals, the ones with most actions first. */
const TOP_COUNTERPARTIES = 20;

/** Action `a` still counts: it is done, and no correction took its place. */
// scope: upstream a condition on an action the query around it already chose
const countedSql = (a: string) => `${a}.status = 'done' AND NOT EXISTS (SELECT 1 FROM agent_actions s WHERE s.supersedes = ${a}.action_id AND s.status IN ('done', 'reversed'))`;

/** Every correction that came after action `a`, as one row `later`. The step back of migration 291 uses the same. */
// scope: upstream the corrections of an action the query around it already chose; only an amount leaves
const laterSql = (a: string) => `LEFT JOIN LATERAL (
  WITH RECURSIVE c AS (
    SELECT * FROM agent_actions WHERE supersedes = ${a}.action_id
    UNION ALL SELECT n.* FROM agent_actions n JOIN c ON n.supersedes = c.action_id)
  SELECT count(*) AS n, bool_or(c.claim_basis = 'confirmed') AS confirmed,
         max(c.spent) FILTER (WHERE c.verb = ${a}.verb AND c.currency = ${a}.currency AND lower(btrim(c.counterparty)) IS NOT DISTINCT FROM lower(btrim(${a}.counterparty))) AS spent
    FROM c) later ON true`;

/**
 * What action `a` takes of a budget. A refund or a lower correction is the agent's own word, so the amount stays used
 * until the owner confirms it: otherwise an agent could spend past a limit by undoing on paper what it spent. Each
 * action counts what it is above the highest amount after it, so a purchase corrected several times takes its highest
 * one once. A correction to another currency, kind or counterparty leaves the whole amount.
 */
const budgetSpentSql = (a: string) => `CASE
  WHEN later.confirmed OR (later.n = 0 AND ${a}.status = 'reversed' AND ${a}.claim_basis = 'confirmed') THEN 0
  ELSE greatest(0, ${a}.spent - COALESCE(later.spent, 0)) END`;

/** The highest amount action `a` corrects that still counts in the budgets, and stops to once the owner confirms `a`; NULL when there is none. */
// scope: upstream the corrections of an action the query around it already chose; only an amount leaves
const correctsSql = (a: string) => `(SELECT jsonb_build_object('spent', e.spent::float8, 'currency', e.currency) FROM (
  WITH RECURSIVE b AS (
    SELECT * FROM agent_actions WHERE action_id = ${a}.supersedes
    UNION ALL SELECT n.* FROM agent_actions n JOIN b ON n.action_id = b.supersedes)
  SELECT * FROM b) e ${laterSql("e")}
  WHERE ${a}.claim_basis <> 'confirmed' AND e.status IN ('done', 'reversed') AND ${budgetSpentSql("e")} > 0 ORDER BY e.spent DESC, e.id LIMIT 1)`;

/** A call's content as a hash, its request id aside. Key order does not matter. */
function contentHash(tool: string, input: object): string {
  const sorted = (v: unknown): unknown => Array.isArray(v) ? v.map(sorted)
    : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)])) : v;
  return createHash("sha256").update(JSON.stringify([tool, sorted({ ...input, request_id: undefined })])).digest("hex");
}

/** The caller's own earlier call with this request id, or null. Another content under the same id is refused. */
async function priorRequest(tx: Engine, tool: string, caller: LedgerCaller, requestId: string, hash: string): Promise<{ action_id: string; status: string; hold_amount: string | null; currency: string | null; hold_expires_at: string | null } | null> {
  const prior = (await tx.query<{ action_id: string; status: string; hold_amount: string | null; currency: string | null; hold_expires_at: string | null; same: boolean }>(
    // scope: upstream the caller's own earlier request, keyed by its principal; another member's is refused below
    `SELECT action_id, status, hold_amount::text AS hold_amount, currency, hold_expires_at::text AS hold_expires_at,
            (member_id IS NOT DISTINCT FROM $3 AND COALESCE(request_hash, $4) = $4) AS same
       FROM agent_actions WHERE principal = $1 AND request_id = $2`,
    [caller.principal, requestId, caller.member, hash],
  )).rows[0];
  if (prior && !prior.same) throw new OperationError("conflict", `${tool}: this request_id was already used for another call`, "Use a new request_id for a new action. To see what the first one recorded, read ledger {request_id}.");
  return prior ?? null;
}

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
async function budgetUse(engine: Engine, verb: AgentVerb, budgets: PolicyAnswer["budgets"], rules: readonly PolicyRule[], now: Date, without: string | null): Promise<BudgetUse[]> {
  const out: BudgetUse[] = [];
  for (const b of budgets) {
    const rule = rules.find((r) => r.id === b.rule_id);
    const params: unknown[] = [b.currency, windowStart(b.window, now).toISOString(), now.toISOString(), without];
    let scope = "";
    if (rule?.verb !== "any") {
      params.push(verb);
      scope += ` AND a.verb = $${params.length}`;
    }
    if (rule?.member_id) {
      params.push(rule.member_id);
      scope += ` AND a.member_id = $${params.length}`;
    }
    // A merchant rule's budget counts that merchant's actions only. (Recipients are not stored on actions, so a
    // recipient-scoped budget counts every recipient: stricter, never looser.)
    if (rule?.merchant) {
      params.push(rule.merchant.trim().toLowerCase());
      scope += ` AND lower(btrim(a.counterparty)) = $${params.length}`;
    }
    const r = (await engine.query<{ used: string; held: string }>(
      // scope: operator-only budget totals across the brain (or one member) for the owner's rule; sums, no row text
      `SELECT COALESCE(sum(${budgetSpentSql("a")}) FILTER (WHERE a.happened_at >= $2::timestamptz AND a.status IN ('done', 'reversed')), 0)::text AS used,
              COALESCE(sum(a.hold_amount) FILTER (WHERE a.status = 'reserved' AND a.hold_expires_at > $3::timestamptz), 0)::text AS held
         FROM agent_actions a ${laterSql("a")}
        WHERE a.currency = $1 AND a.action_id IS DISTINCT FROM $4 AND (a.status = 'reserved' OR a.happened_at >= $2::timestamptz)${scope}`,
      params,
    )).rows[0]!;
    const used = Number(r.used);
    const held = Number(r.held);
    out.push({ ...b, used, held, left: Math.max(0, Math.round((b.amount - used - held) * 100) / 100) });
  }
  return out;
}

/** An answer with what its budgets have left. */
export type CheckedPolicy = Omit<PolicyAnswer, "budgets"> & { budgets: BudgetUse[] };

/** A budget without room for the amount makes the answer ask, whatever its rule says. An enforced one is named first. */
function askWithoutRoom(policy: PolicyAnswer, budgets: readonly BudgetUse[], amount: number): void {
  if (policy.decision === "deny") return;
  const short = budgets.filter((b) => b.left < amount);
  const b = short.find((x) => x.enforce) ?? short[0];
  if (b === undefined) return;
  policy.decision = "ask";
  policy.requires_approval = true;
  policy.reason = `${policy.reason} The ${b.window} budget of rule ${b.rule_id} has ${b.left} ${b.currency} left: ${b.enforce ? "policy_reserve refuses more than that, and only the owner can raise it." : "ask the user first."}`;
}

/**
 * The owner's answer to one action, with what each budget that covers it has used, held and left now. Holds nothing.
 * `without` leaves one action out: a repeated reserve is not weighed against its own hold.
 */
export async function checkPolicy(engine: Engine, member: string | null, q: PolicyQuestion, now = new Date(), without: string | null = null): Promise<CheckedPolicy> {
  const rules = await readRules(engine, member);
  const policy = decide(rules, q);
  const budgets = await budgetUse(engine, q.verb, policy.budgets, rules, now, without);
  if (q.amount) askWithoutRoom(policy, budgets, q.amount.value);
  return { ...policy, budgets };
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
  policy: Omit<PolicyAnswer, "budgets">;
  budgets: BudgetUse[];
  reserved: { action_id: string; amount: number; currency: string; expires_at: string } | null;
  replayed?: boolean;
  /** On a replay: the action the first call created, as it stands now (settled or not; `expired` when its hold ran out). */
  action?: { action_id: string; status: string };
  note?: string;
}

function hold(budgets: BudgetUse[], amount: number): void {
  for (const b of budgets) {
    b.held += amount;
    b.left = Math.max(0, Math.round((b.left - amount) * 100) / 100);
  }
}

export async function policyReserve(engine: Engine, caller: LedgerCaller, input: ReserveInput, now = new Date()): Promise<ReserveResult> {
  const question: PolicyQuestion = { verb: input.verb, amount: input.amount, ...(input.merchant ? { merchant: input.merchant } : {}), ...(input.to ? { to: input.to } : {}) };
  const hash = contentHash("policy_reserve", input);
  return engine.transaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [BUDGET_LOCK]);
    if (input.request_id) {
      const prior = await priorRequest(tx, "policy_reserve", caller, input.request_id, hash);
      if (prior) {
        const expires = prior.hold_expires_at === null ? null : new Date(prior.hold_expires_at);
        const live = expires !== null && expires > now;
        const { budgets, ...policy } = await checkPolicy(tx, caller.member, question, now, live ? prior.action_id : null);
        if (live) hold(budgets, Number(prior.hold_amount));
        const expired = expires !== null && !live;
        return {
          policy,
          budgets,
          reserved: live ? { action_id: prior.action_id, amount: Number(prior.hold_amount), currency: prior.currency!, expires_at: expires.toISOString() } : null,
          replayed: true,
          action: { action_id: prior.action_id, status: expired ? "expired" : prior.status },
          ...(expired ? { note: "this hold ran out and its budget was freed: reserve again with a new request_id" } : {}),
        };
      }
    }
    const { budgets, ...policy } = await checkPolicy(tx, caller.member, question, now);
    if (policy.decision === "deny") return { policy, budgets, reserved: null };
    const full = budgets.find((b) => b.enforce && b.left < input.amount.value);
    if (full) {
      throw new OperationError("budget_exhausted", `policy_reserve: the ${full.window} budget of rule ${full.rule_id} has ${full.left} ${full.currency} left, less than ${input.amount.value}; nothing was held`, "Ask the user; only the owner can raise the budget (memrain policy on the brain host).");
    }
    const actionId = newActionId();
    const expires = new Date(now.getTime() + HOLD_TTL_MS);
    await tx.query(
      `INSERT INTO agent_actions (action_id, request_id, principal, member_id, source_id, verb, status, summary, counterparty, harness, currency, hold_amount, hold_expires_at, rule_id, approval_by, request_hash)
       VALUES ($1, $2, $3, $4, $5, $6, 'reserved', $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [actionId, input.request_id ?? null, caller.principal, caller.member, caller.writeSource, input.verb, input.summary, input.merchant ?? null, input.harness ?? null,
        input.amount.currency, input.amount.value, expires.toISOString(), policy.rule?.id ?? null, policy.requires_approval ? "none" : "policy", input.request_id ? hash : null],
    );
    hold(budgets, input.amount.value);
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
  /** The done action this new one corrects. */
  supersedes?: string;
  request_id?: string;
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

/** Limits a statement on agent_actions (alias a) to the caller's own actions: its member's, or its key's when it has none. */
const ownScope = (caller: LedgerCaller, params: unknown[]) => readerScope({ ...caller, owner: false }, params);

export async function logAction(engine: Engine, caller: LedgerCaller, input: LogInput): Promise<Record<string, unknown>> {
  const tool = "log_action";
  const spent = money(tool, "spent", input.spent);
  const saved = money(tool, "saved", input.saved);
  const hasMoney = spent !== null || saved !== null;
  const currency = input.currency === undefined ? null : input.currency.toUpperCase();
  if (hasMoney && (currency === null || !/^[A-Z]{3}$/.test(currency))) throw new OperationError("invalid_params", `${tool}: an amount needs a three-letter \`currency\``, "Pass e.g. currency USD.");
  if ((saved === null) !== (input.saved_period === undefined)) throw new OperationError("invalid_params", `${tool}: \`saved\` goes with \`saved_period\` (once, monthly or yearly), never annualized`, "Pass both, or neither.");
  const minutes = input.minutes_saved === undefined ? null : Math.round(input.minutes_saved);
  if (minutes !== null && (!Number.isFinite(minutes) || minutes < 0 || minutes > MAX_MINUTES_SAVED)) throw new OperationError("invalid_params", `${tool}: \`minutes_saved\` must be 0 to ${MAX_MINUTES_SAVED}`, `Pass whole minutes, at most ${MAX_MINUTES_SAVED} (8 hours) for one action.`);
  const status = input.status ?? "done";
  if (input.supersedes !== undefined && (input.action_id !== undefined || status !== "done")) {
    throw new OperationError("invalid_params", `${tool}: \`supersedes\` goes with a new action that is done`, "Log the corrected action without action_id or status.");
  }
  if (input.action_id !== undefined && input.request_id !== undefined) {
    throw new OperationError("invalid_params", `${tool}: \`request_id\` goes with a new action, not with \`action_id\``, "Leave request_id out. After a lost response send the same call again: the action_id makes it a replay.");
  }
  // Back to proposed would drop the hold without an end, and its budget with it.
  if (input.action_id !== undefined && status === "proposed") {
    throw new OperationError("invalid_params", `${tool}: an action on record ends as done, failed or cancelled, not as proposed`, "Leave it as it is until you know how it ended.");
  }
  if (status === "reversed") return reverseAction(engine, caller, input, hasMoney || minutes !== null);
  if (input.action_id === undefined && !input.summary?.trim()) throw new OperationError("invalid_params", `${tool}: \`summary\` is required for a new action`, "Say what was done, at most 200 characters.");
  const hash = contentHash(tool, input);
  const claim = async (tx: Engine) => {
    const refs = (input.evidence ?? []).map((e) => e.trim()).filter(Boolean).slice(0, 10);
    const evidenced = await readableEvidence(tx, refs, caller.readSources);
    if (hasMoney && evidenced.length === 0 && input.estimated !== true) {
      throw new OperationError("invalid_params", `${tool}: an amount needs evidence (a page slug you can read) or estimated: true`, "Cite the receipt or confirmation page, or mark the amount estimated.");
    }
    return {
      basis: !hasMoney && minutes === null ? "none" : evidenced.length > 0 ? "evidenced" : "estimated",
      evidence: refs.map((ref) => ({ ref, readable: evidenced.includes(ref) })),
    };
  };

  // Everything below runs under the budget lock: a retry sees what the first call wrote, and a settle or a correction
  // and a concurrent reserve see one consistent budget.
  return engine.transaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [BUDGET_LOCK]);
    if (input.action_id !== undefined) {
      // Settle a hold, or move a proposed action on: only the principal (and member) that made it, once.
      const actionId = input.action_id;
      const row = (await tx.query<{ status: string; hold_amount: string | null; currency: string | null; verb: string; counterparty: string | null; settle_hash: string | null; expired: boolean }>(
        // scope: upstream only an action this principal and member made
        `SELECT status, hold_amount::text AS hold_amount, currency, verb, counterparty, settle_hash, (status = 'reserved' AND hold_expires_at <= now()) AS expired FROM agent_actions
          WHERE action_id = $1 AND principal = $2 AND member_id IS NOT DISTINCT FROM $3 FOR UPDATE`,
        [actionId, caller.principal, caller.member])).rows[0];
      if (!row) throw new OperationError("not_found", `${tool}: no action ${actionId} made by this credential`, "Pass the action_id policy_reserve or log_action returned to you.");
      if (row.settle_hash === hash) return { ok: true, action_id: actionId, status: row.status, replayed: true };
      if (row.status !== "reserved" && row.status !== "proposed") throw new OperationError("conflict", `${tool}: action ${actionId} is already ${row.status}`, "To correct it, log a new action with supersedes; to undo it in full, pass status reversed.");
      if (row.verb !== input.verb) throw new OperationError("invalid_params", `${tool}: action ${actionId} was reserved for ${row.verb}`, `Pass verb ${row.verb}.`);
      if (row.expired && status === "done") {
        throw new OperationError("conflict", `${tool}: the hold ${actionId} expired and its budget was freed, so it cannot be settled as done`, "Log the spend as a new action, then pass status cancelled for this hold.");
      }
      // The merchant a hold was checked against stays the merchant it is spent at.
      const norm = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();
      if (row.status === "reserved" && row.counterparty !== null && input.counterparty !== undefined && norm(input.counterparty) !== norm(row.counterparty)) {
        throw new OperationError("invalid_params", `${tool}: action ${actionId} was held for ${row.counterparty}`, "Log a spend at another merchant as a new action (policy_reserve first).");
      }
      if (row.currency !== null && currency !== null && currency !== row.currency) {
        throw new OperationError("invalid_params", `${tool}: action ${actionId} was held in ${row.currency}`, `Report the amount in ${row.currency}, or log a new action.`);
      }
      const { basis, evidence } = await claim(tx);
      const held = row.hold_amount === null ? null : Number(row.hold_amount);
      // A settled hold with no amount records the held amount, as an estimate.
      const settledSpent = spent ?? (status === "done" && held !== null ? held : null);
      const settledBasis = spent === null && settledSpent !== null ? "estimated" : basis;
      await tx.query(
        `UPDATE agent_actions SET status = $2, summary = COALESCE($3, summary), counterparty = COALESCE($4, counterparty), currency = $5,
                spent = $6, saved = $7, saved_period = $8, claim_basis = $9, minutes_saved = $10, evidence = $11::text::jsonb,
                hold_amount = NULL, hold_expires_at = NULL, happened_at = now(), updated_at = now(), settle_hash = $12
          WHERE action_id = $1`,
        [actionId, status, input.summary?.slice(0, 200) ?? null, input.counterparty?.slice(0, 200) ?? null,
          settledSpent === null && saved === null ? null : currency ?? row.currency, settledSpent, saved, input.saved_period ?? null, settledBasis, minutes, JSON.stringify(evidence), hash],
      );
      // What happened is recorded as reported; spending past the hold is said, never hidden.
      const over = held !== null && settledSpent !== null && settledSpent > held ? Math.round((settledSpent - held) * 100) / 100 : 0;
      return { ok: true, action_id: actionId, status, claim_basis: settledBasis, evidence, settled_hold: held, ...(over > 0 ? { exceeded_hold_by: over, note: "spent more than was held: the budget was checked for the held amount only" } : {}) };
    }

    const prior = input.request_id ? await priorRequest(tx, tool, caller, input.request_id, hash) : null;
    if (prior) return { ok: true, action_id: prior.action_id, status: prior.status, replayed: true };
    let happenedAt: string | null = null;
    if (input.supersedes !== undefined) {
      const old = await ownAction(tx, caller, input.supersedes);
      if (old.status !== "done") throw new OperationError("conflict", `${tool}: action ${input.supersedes} is ${old.status}, so there is nothing to correct`, "Only an action that is done is corrected.");
      if (old.superseded_by !== null) throw new OperationError("conflict", `${tool}: action ${input.supersedes} was already corrected by ${old.superseded_by}`, `Pass supersedes ${old.superseded_by} to correct it again.`);
      // Without an amount there is nothing the owner could confirm, and the first one would stay in the budget for good.
      if (!hasMoney && Number(old.spent) > 0) {
        throw new OperationError("invalid_params", `${tool}: action ${input.supersedes} spent ${Number(old.spent)} ${old.currency}, so its correction needs an amount`, `Pass what was really spent in ${old.currency}, 0 if nothing was; if it was undone in full, pass its action_id with status reversed.`);
      }
      // The correction counts when the action happened, not when it was noticed.
      happenedAt = old.happened_at;
    }
    const { basis, evidence } = await claim(tx);
    const actionId = newActionId();
    await tx.query(
      `INSERT INTO agent_actions (action_id, request_id, principal, member_id, source_id, verb, status, summary, counterparty, harness, currency, spent, saved, saved_period, claim_basis, minutes_saved, evidence, supersedes, happened_at, request_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::text::jsonb, $18, COALESCE($19::timestamptz, now()), $20)`,
      [actionId, input.request_id ?? null, caller.principal, caller.member, caller.writeSource, input.verb, status, input.summary!.trim().slice(0, 200),
        input.counterparty?.slice(0, 200) ?? null, input.harness?.slice(0, 100) ?? null, hasMoney ? currency : null, spent, saved, input.saved_period ?? null,
        basis, minutes, JSON.stringify(evidence), input.supersedes ?? null, happenedAt, input.request_id ? hash : null],
    );
    return { ok: true, action_id: actionId, status, claim_basis: basis, evidence, ...(input.supersedes !== undefined ? { supersedes: input.supersedes } : {}) };
  });
}

/** One of the caller's own actions, locked; an id it cannot see is not found. */
async function ownAction(tx: Engine, caller: LedgerCaller, actionId: string): Promise<{ status: string; verb: string; spent: string | null; currency: string | null; happened_at: string; superseded_by: string | null }> {
  const params: unknown[] = [actionId];
  const row = (await tx.query<{ status: string; verb: string; spent: string | null; currency: string | null; happened_at: string; superseded_by: string | null }>(
    // scope: upstream ownScope keeps this to the caller's own actions in its sources
    `SELECT a.status, a.verb, a.spent::text AS spent, a.currency, a.happened_at::text AS happened_at, (SELECT s.action_id FROM agent_actions s WHERE s.supersedes = a.action_id) AS superseded_by
       FROM agent_actions a WHERE a.action_id = $1${ownScope(caller, params)} FOR UPDATE OF a`, params)).rows[0];
  if (!row) throw new OperationError("not_found", `log_action: no action ${actionId} of yours`, "Pass an action_id that ledger {entries: true} lists for you.");
  return row;
}

/**
 * A done action was undone in full: it stays on file as reversed and counts nothing in the totals. Its amount is the
 * agent's claim again, also when the owner had confirmed the purchase, so a budget gets it back on a new confirmation.
 */
async function reverseAction(engine: Engine, caller: LedgerCaller, input: LogInput, hasAmounts: boolean): Promise<Record<string, unknown>> {
  const actionId = input.action_id;
  if (actionId === undefined || hasAmounts) {
    throw new OperationError("invalid_params", "log_action: status reversed takes the `action_id` of an action that was undone in full, and no amounts", "For a part of it, log a new action with supersedes and the amount that stands.");
  }
  return engine.transaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [BUDGET_LOCK]);
    const row = await ownAction(tx, caller, actionId);
    if (row.verb !== input.verb) throw new OperationError("invalid_params", `log_action: action ${actionId} was ${row.verb}`, `Pass verb ${row.verb}.`);
    if (row.status === "reversed") return { ok: true, action_id: actionId, status: "reversed", replayed: true };
    if (row.status !== "done") throw new OperationError("conflict", `log_action: action ${actionId} is ${row.status}, so there is nothing to reverse`, "Pass status cancelled for a hold or a proposed action.");
    const spent = (await tx.query<{ spent: boolean }>(
      // scope: upstream the action ownAction read above
      `UPDATE agent_actions SET status = 'reversed', claim_basis = CASE WHEN claim_basis = 'confirmed' THEN 'estimated' ELSE claim_basis END, updated_at = now()
        WHERE action_id = $1 RETURNING spent > 0 AS spent`, [actionId])).rows[0]?.spent === true;
    return { ok: true, action_id: actionId, status: "reversed", ...(spent ? { note: "a budget gets this amount back once the owner confirms it" } : {}) };
  });
}

export interface LedgerTotals {
  since: string;
  actions: number;
  by_verb: Record<string, number>;
  minutes_saved: { confirmed: number; estimated: number };
  money: Array<{ currency: string; spent: Record<string, number>; saved: Record<string, Record<string, number>> }>;
  /** The counterparties with most actions, at most TOP_COUNTERPARTIES; money by currency, savings by currency and period. */
  by_counterparty: Array<{ counterparty: string; actions: number; spent: Record<string, number>; saved: Record<string, number> }>;
  holds: Array<{ currency: string; amount: number; count: number }>;
  /** Holds of the window that ran out before anybody said what happened. */
  holds_expired: number;
}

const sameCounterparty = (params: unknown[], counterparty: string | undefined): string =>
  counterparty === undefined ? "" : ` AND lower(btrim(a.counterparty)) = $${params.push(counterparty.trim().toLowerCase())}`;

export async function ledgerTotals(engine: Engine, caller: LedgerCaller, since: Date, opts: { now?: Date; counterparty?: string } = {}): Promise<LedgerTotals> {
  const params: unknown[] = [since.toISOString()];
  const where = `${countedSql("a")} AND a.happened_at >= $1::timestamptz${readerScope(caller, params)}${sameCounterparty(params, opts.counterparty)}`;
  const rows = (await engine.query<{ verb: string; currency: string | null; saved_period: string | null; claim_basis: string; minutes_confirmed: boolean; n: number; minutes: string | null; spent: string | null; saved: string | null }>(
    // scope: upstream readerScope applies the caller's source scope and member
    `SELECT a.verb, a.currency, a.saved_period, a.claim_basis, a.minutes_confirmed, count(*)::int AS n,
            sum(a.minutes_saved)::text AS minutes, sum(a.spent)::text AS spent, sum(a.saved)::text AS saved
       FROM agent_actions a WHERE ${where} GROUP BY 1, 2, 3, 4, 5 ORDER BY 1, 2, 3, 4, 5`,
    params,
  )).rows;
  const byVerb: Record<string, number> = {};
  const minutes = { confirmed: 0, estimated: 0 };
  const money = new Map<string, { spent: Record<string, number>; saved: Record<string, Record<string, number>> }>();
  const add = (o: Record<string, number>, k: string, v: number) => { o[k] = Math.round(((o[k] ?? 0) + v) * 100) / 100; };
  for (const r of rows) {
    byVerb[r.verb] = (byVerb[r.verb] ?? 0) + r.n;
    minutes[r.minutes_confirmed ? "confirmed" : "estimated"] += Number(r.minutes ?? 0);
    if (r.currency) {
      const m = money.get(r.currency) ?? { spent: {}, saved: {} };
      if (r.spent !== null) add(m.spent, r.claim_basis, Number(r.spent));
      if (r.saved !== null) add(m.saved[r.saved_period!] ??= {}, r.claim_basis, Number(r.saved));
      money.set(r.currency, m);
    }
  }
  const parties = (await engine.query<{ counterparty: string; actions: number; currency: string | null; saved_period: string | null; spent: string | null; saved: string | null }>(
    // scope: upstream readerScope applies the caller's source scope and member
    `WITH counted AS (SELECT lower(btrim(a.counterparty)) AS party, btrim(a.counterparty) AS name, a.currency, a.saved_period, a.spent, a.saved
                        FROM agent_actions a WHERE ${where} AND btrim(a.counterparty) <> ''),
          top AS (SELECT party, mode() WITHIN GROUP (ORDER BY name) AS name, count(*)::int AS actions FROM counted GROUP BY party ORDER BY count(*) DESC, party LIMIT ${TOP_COUNTERPARTIES})
     SELECT t.name AS counterparty, t.actions, c.currency, c.saved_period, sum(c.spent)::text AS spent, sum(c.saved)::text AS saved
       FROM top t JOIN counted c ON c.party = t.party GROUP BY t.party, t.name, t.actions, c.currency, c.saved_period ORDER BY t.actions DESC, t.party, c.currency, c.saved_period`,
    params,
  )).rows;
  const byParty = new Map<string, LedgerTotals["by_counterparty"][number]>();
  for (const r of parties) {
    const p = byParty.get(r.counterparty) ?? { counterparty: r.counterparty, actions: r.actions, spent: {}, saved: {} };
    if (r.spent !== null) add(p.spent, r.currency!, Number(r.spent));
    if (r.saved !== null) add(p.saved, `${r.currency} ${r.saved_period}`, Number(r.saved));
    byParty.set(r.counterparty, p);
  }
  const hp: unknown[] = [(opts.now ?? new Date()).toISOString(), since.toISOString()];
  const holds = (await engine.query<{ currency: string; amount: string | null; n: number; expired: number }>(
    // scope: upstream readerScope applies the caller's source scope and member
    `SELECT a.currency, sum(a.hold_amount) FILTER (WHERE a.hold_expires_at > $1::timestamptz)::text AS amount,
            count(*) FILTER (WHERE a.hold_expires_at > $1::timestamptz)::int AS n,
            count(*) FILTER (WHERE a.hold_expires_at <= $1::timestamptz AND a.happened_at >= $2::timestamptz)::int AS expired
       FROM agent_actions a WHERE a.status = 'reserved'${readerScope(caller, hp)}${sameCounterparty(hp, opts.counterparty)} GROUP BY a.currency ORDER BY a.currency`, hp)).rows;
  return {
    since: since.toISOString(),
    actions: rows.reduce((n, r) => n + r.n, 0),
    by_verb: byVerb,
    minutes_saved: minutes,
    money: [...money.entries()].sort().map(([currency, m]) => ({ currency, ...m })),
    by_counterparty: [...byParty.values()],
    holds: holds.filter((h) => h.n > 0).map((h) => ({ currency: h.currency, amount: Number(h.amount), count: h.n })),
    holds_expired: holds.reduce((n, h) => n + h.expired, 0),
  };
}

/** Entries newest first. `before` is the action_id the last page ended with. */
export async function ledgerEntries(
  engine: Engine,
  caller: LedgerCaller,
  opts: {
    since: Date; verb?: string; status?: string; limit: number; counterparty?: string; before?: string; actionId?: string; requestId?: string;
    /** Words of the summary, the counterparty or the app. */
    query?: string;
  },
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
    where += sameCounterparty(params, opts.counterparty);
    if (opts.query) where += ` AND strpos(lower(concat_ws(' ', a.summary, a.counterparty, a.harness)), lower($${params.push(opts.query)})) > 0`;
    if (opts.before !== undefined) {
      const at: unknown[] = [opts.before];
      const last = (await engine.query<{ id: string; happened_at: string }>(
        // scope: upstream readerScope applies the caller's source scope and member
        `SELECT a.id::text AS id, a.happened_at::text AS happened_at FROM agent_actions a WHERE a.action_id = $1${readerScope(caller, at)}`, at)).rows[0];
      if (!last) throw new OperationError("invalid_params", "ledger: `before` is no action you can read", "Pass the next_before of the page you have, or leave it out to start from the newest.");
      params.push(last.happened_at, last.id);
      where += ` AND (a.happened_at, a.id) < ($${params.length - 1}::timestamptz, $${params.length}::bigint)`;
    }
  }
  const scope = readerScope(caller, params);
  params.push(opts.limit);
  const rows = await engine.query<Record<string, unknown>>(
    // scope: upstream readerScope applies the caller's source scope and member
    `SELECT a.action_id, a.verb, a.status, a.summary, a.counterparty, a.harness, a.currency, a.spent::float8 AS spent, a.saved::float8 AS saved,
            a.saved_period, a.claim_basis, a.minutes_saved, a.minutes_confirmed, a.supersedes,
            (SELECT s.action_id FROM agent_actions s WHERE s.supersedes = a.action_id) AS superseded_by, a.evidence, a.approval_by, a.rule_id::int AS rule_id,
            a.hold_amount::float8 AS hold_amount, a.hold_expires_at::text AS hold_expires_at, a.happened_at::text AS happened_at, ${correctsSql("a")} AS corrects
       FROM agent_actions a WHERE ${where}${scope} ORDER BY a.happened_at DESC, a.id DESC LIMIT $${params.length}`,
    params,
  );
  return rows.rows;
}

export interface Confirmed { status: string; summary: string; currency: string | null; spent: number | null; saved: number | null; saved_period: string | null; minutes_saved: number | null; amount: boolean; minutes: boolean;
  /** The earlier amount this confirmation frees in the budgets. */
  corrects: { spent: number; currency: string } | null }

/**
 * The owner confirms what an action reported: that it was done, or that it was undone. Its amount is confirmed by naming the action; its minutes
 * only when the owner repeats their number, so a made-up figure is never confirmed unseen. `seen` is the status the owner was shown, so a purchase called undone in the meantime is not confirmed as a refund. Null when there is no such
 * action with something to confirm. `mayFree` false: one that gives a budget money back is refused (precondition_required).
 */
export async function confirmAction(engine: Engine, actionId: string, minutes?: number, seen: "done" | "reversed" = "done", mayFree = true): Promise<Confirmed | null> {
  return engine.transaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [BUDGET_LOCK]);
    const row = (await tx.query<Omit<Confirmed, "amount" | "minutes">>(
      // scope: operator-only the owner confirms one action on the brain host
      `SELECT a.status, a.summary, a.currency, a.spent::float8 AS spent, a.saved::float8 AS saved, a.saved_period, a.minutes_saved, ${correctsSql("a")} AS corrects FROM agent_actions a
        WHERE a.action_id = $1 AND a.status IN ('done', 'reversed') AND a.claim_basis <> 'none' FOR UPDATE OF a`, [actionId])).rows[0];
    if (!row) return null;
    if (row.status !== seen) throw new OperationError("conflict", `the action is ${row.status} now, not ${seen}; nothing was confirmed`, "Look at it again.");
    const amount = row.spent !== null || row.saved !== null;
    if (minutes !== undefined && minutes !== row.minutes_saved) {
      throw new OperationError("invalid_params", `the action reports ${row.minutes_saved ?? "no"} minutes, not ${minutes}; nothing was confirmed`, "Repeat the number the action reports.");
    }
    if (!amount && minutes === undefined) {
      throw new OperationError("invalid_params", `the action reports ${row.minutes_saved} minutes and no amount; nothing was confirmed`, `To confirm the minutes, repeat their number: --minutes ${row.minutes_saved}`);
    }
    if (!mayFree && amount && (row.corrects !== null || (row.status === "reversed" && Number(row.spent) > 0))) {
      throw new OperationError("precondition_required", "confirming this gives a limit its money back; nothing was confirmed", "Confirm it is you first.");
    }
    await tx.query(
      `UPDATE agent_actions SET claim_basis = CASE WHEN $2::boolean THEN 'confirmed' ELSE claim_basis END, minutes_confirmed = minutes_confirmed OR $3::boolean, updated_at = now() WHERE action_id = $1`,
      [actionId, amount, minutes !== undefined]);
    return { ...row, amount, minutes: minutes !== undefined };
  });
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
