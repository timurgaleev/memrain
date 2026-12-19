/**
 * The owner's side of the agent action policy and ledger, on the brain host:
 *
 *   memrain policy list [--json]
 *   memrain policy add <verb|any> allow|ask|deny [--merchant M] [--to self|household|known|new]
 *          [--usd N | --cap "N CUR"] [--budget "N CUR/day|week|month"] [--enforce] [--note T] [--json]
 *   memrain policy retire <rule-id> [--json]
 *   memrain ledger [--since 30d] [--entries] [--limit N] [--json]
 *   memrain ledger confirm <action-id> [--json]
 *   memrain value [--json]
 *
 * Agents read the policy and write the ledger over MCP (policy_check,
 * policy_reserve, log_action, ledger); only the owner writes rules, here.
 * Nothing here calls a model.
 */
import { loadConfig } from "../core/config.ts";
import { Storage } from "../core/storage.ts";
import { withStorage } from "./with-storage.ts";
import { addRule, readRules, retireRule, isAgentVerb, isRecipientClass, AGENT_VERBS, type BudgetWindow, type PolicyDecision } from "../core/actions/policy.ts";
import { confirmAction, ledgerEntries, ledgerTotals, parseSinceDays } from "../core/actions/ledger.ts";
import { buildValueCard, renderValueCard } from "../core/actions/value-card.ts";

export interface AgentActionsOptions {
  cmd: "policy" | "ledger" | "value";
  positional: readonly string[];
  /** The flags each command reads, by name. */
  values: ReadonlyMap<string, string>;
  flags: ReadonlySet<string>;
  storage?: Storage;
}

const HOST = { principal: "host-cli", member: null, owner: true, readSources: undefined, writeSource: "default" } as const;

function out(json: boolean, value: unknown, text: string): number {
  console.log(json ? JSON.stringify({ ok: true, ...(value as object) }, null, 2) : text);
  return 0;
}

function fail(cmd: string, msg: string, json: boolean): number {
  if (json) console.log(JSON.stringify({ ok: false, error: msg }));
  else console.error(`memrain ${cmd}: ${msg}`);
  return 1;
}

/** "40 USD" → {value, currency}; null when malformed. */
export function parseMoney(raw: string): { value: number; currency: string } | null {
  const m = /^\s*(\d+(?:\.\d{1,2})?)\s*([A-Za-z]{3})\s*$/.exec(raw);
  return m ? { value: Number(m[1]), currency: m[2]!.toUpperCase() } : null;
}

/** "100 USD/month" → amount + window; null when malformed. */
export function parseBudget(raw: string): { value: number; currency: string; window: BudgetWindow } | null {
  const [money, window] = raw.split("/");
  const parsed = money ? parseMoney(money) : null;
  if (!parsed || (window !== "day" && window !== "week" && window !== "month")) return null;
  return { ...parsed, window };
}

export async function runAgentActions(o: AgentActionsOptions): Promise<number> {
  const json = o.flags.has("--json");
  const storage = o.storage ?? new Storage(loadConfig());
  const sub = o.positional[0];
  return withStorage(storage, async () => {
    const e = storage.engine();
    if (o.cmd === "value") {
      const card = await buildValueCard(e);
      return out(json, card, renderValueCard(card));
    }
    if (o.cmd === "ledger") {
      if (sub === "confirm") {
        const id = o.positional[1];
        if (!id) return fail("ledger", "confirm needs an action id", json);
        const ok = await confirmAction(e, id);
        return ok ? out(json, { action_id: id, confirmed: true }, `confirmed ${id}`) : fail("ledger", `no done action ${id} with an amount or minutes to confirm`, json);
      }
      if (sub !== undefined) return fail("ledger", `unknown subcommand '${sub}' (confirm)`, json);
      const since = parseSinceDays(o.values.get("--since"), "ledger");
      if (o.flags.has("--entries")) {
        const limit = Number(o.values.get("--limit") ?? 50);
        if (!Number.isInteger(limit) || limit < 1 || limit > 500) return fail("ledger", "--limit must be 1-500", json);
        const rows = await ledgerEntries(e, HOST, { since, limit });
        return out(json, { entries: rows }, rows.map((r) => `${r.happened_at} ${r.action_id} ${r.verb} ${r.status} ${r.summary}`).join("\n") || "no actions");
      }
      const t = await ledgerTotals(e, HOST, since);
      return out(json, t, JSON.stringify(t, null, 2));
    }
    // policy
    if (sub === undefined || sub === "list") {
      const rules = await readRules(e, null, true);
      return out(json, { rules }, rules.map((r) => `#${r.id} ${r.verb} ${r.decision}${r.merchant ? ` merchant=${r.merchant}` : ""}${r.recipient ? ` to=${r.recipient}` : ""}`
        + `${r.max_amount !== null ? ` cap=${r.max_amount} ${r.currency}` : ""}${r.budget_window ? ` budget=${r.budget_amount} ${r.currency}/${r.budget_window}${r.enforce ? " enforced" : ""}` : ""}`
        + `${r.note ? ` (${r.note})` : ""}`).join("\n") || "no rules: agents ask before every outside action");
    }
    if (sub === "retire") {
      const id = Number(o.positional[1]);
      if (!Number.isInteger(id) || id < 1) return fail("policy", "retire needs a rule id", json);
      return (await retireRule(e, id)) ? out(json, { retired: id }, `retired rule ${id}`) : fail("policy", `no live rule ${id}`, json);
    }
    if (sub === "add") {
      const verb = o.positional[1];
      const decision = o.positional[2] as PolicyDecision | undefined;
      if (!verb || (verb !== "any" && !isAgentVerb(verb))) return fail("policy", `add needs a verb: any, ${AGENT_VERBS.join(", ")}`, json);
      const budget = o.values.get("--budget");
      if (decision !== "allow" && decision !== "ask" && decision !== "deny") return fail("policy", "add needs a decision: allow, ask or deny (a budget rule decides too)", json);
      const to = o.values.get("--to");
      if (to !== undefined && !isRecipientClass(to)) return fail("policy", "--to takes self, household, known or new", json);
      const capRaw = o.values.get("--cap") ?? (o.values.get("--usd") !== undefined ? `${o.values.get("--usd")} USD` : undefined);
      const cap = capRaw === undefined ? null : parseMoney(capRaw);
      if (capRaw !== undefined && cap === null) return fail("policy", "--cap takes an amount and currency, e.g. \"50 USD\"", json);
      const b = budget === undefined ? null : parseBudget(budget);
      if (budget !== undefined && b === null) return fail("policy", "--budget takes e.g. \"100 USD/month\" (day, week or month)", json);
      if (cap && b && cap.currency !== b.currency) return fail("policy", "--cap and --budget must use one currency", json);
      const id = await addRule(e, {
        verb, decision, merchant: o.values.get("--merchant") ?? null, recipient: (to as never) ?? null,
        currency: cap?.currency ?? b?.currency ?? null, max_amount: cap?.value ?? null,
        budget_window: b?.window ?? null, budget_amount: b?.value ?? null, enforce: o.flags.has("--enforce"),
        member_id: null, note: o.values.get("--note") ?? null,
      }, "host-cli");
      return out(json, { rule_id: id }, `added rule ${id}`);
    }
    return fail("policy", `unknown subcommand '${sub}' (list, add, retire)`, json);
  });
}
