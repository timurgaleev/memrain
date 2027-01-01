/**
 * The owner's side of the agent action policy and ledger, on the brain host:
 *
 *   memrain policy list [--json]
 *   memrain policy add <verb|any> allow|ask|deny [--merchant M] [--to self|household|known|new]
 *          [--usd N | --cap "N CUR"] [--budget "N CUR/day|week|month"] [--enforce] [--without-asking] [--note T] [--json]
 *   memrain policy retire <rule-id> [--json]
 *   memrain policy preset [<name>] [--json]
 *   memrain ledger [--since 30d] [--counterparty X] [--entries] [--limit N] [--before ACTION] [--json]
 *   memrain ledger confirm <action-id> [--minutes N] [--undone] [--json]
 *   memrain value [--json]
 *
 * Agents read the policy and write the ledger over MCP (policy_check,
 * policy_reserve, log_action, ledger); only the owner writes rules and
 * confirms what an action reported, here.
 * Nothing here calls a model.
 */
import { loadConfig } from "../core/config.ts";
import { Storage } from "../core/storage.ts";
import { withStorage } from "./with-storage.ts";
import { addRule, describeRule, readRules, retireRule, silencedBy, isAgentVerb, isRecipientClass, AGENT_VERBS, type BudgetWindow, type PolicyDecision, type PolicyRule } from "../core/actions/policy.ts";
import { confirmAction, ledgerEntries, ledgerTotals, parseSinceDays } from "../core/actions/ledger.ts";
import { applyPreset, POLICY_PRESETS } from "../core/actions/presets.ts";
import { OperationError } from "../core/operation-error.ts";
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

const named = (r: PolicyRule) => `rule ${r.id}: ${describeRule(r)}`;
/** Rules in one line; on a brain with many members the rest are counted. */
const MAX_NAMED = 5;
const listed = (rules: readonly PolicyRule[]) => `${rules.slice(0, MAX_NAMED).map(named).join("; ")}${rules.length > MAX_NAMED ? `; and ${rules.length - MAX_NAMED} more (memrain policy list)` : ""}`;

/** "40 USD" → {value, currency}; null when malformed. */
export function parseMoney(raw: string): { value: number; currency: string } | null {
  const m = /^\s*(\d+(?:\.\d{1,2})?)\s*([A-Z]{3})\s*$/i.exec(raw);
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
        const raw = o.values.get("--minutes");
        if (raw !== undefined && !/^\d{1,6}$/.test(raw)) return fail("ledger", "--minutes takes the number of minutes the action reports", json);
        const undone = o.flags.has("--undone");
        let c: Awaited<ReturnType<typeof confirmAction>>;
        try {
          c = await confirmAction(e, id, raw === undefined ? undefined : Number(raw), undone ? "reversed" : "done");
        } catch (err) {
          if (!(err instanceof OperationError)) throw err;
          if (err.code === "conflict" && !undone) return fail("ledger", `${err.message}. To confirm that it was undone: memrain ledger confirm ${id} --undone`, json);
          return fail("ledger", `${err.message}. ${err.suggestion ?? ""}`.trim(), json);
        }
        if (c === null) return fail("ledger", `no done action ${id} with an amount or minutes to confirm`, json);
        const what = [
          ...(c.amount && c.spent !== null ? [`spent ${c.spent} ${c.currency}`] : []),
          ...(c.amount && c.saved !== null ? [`saved ${c.saved} ${c.currency} ${c.saved_period}`] : []),
          ...(c.minutes ? [`${c.minutes_saved} minutes`] : []),
        ].join(", ");
        const freed = c.corrects === null ? "" : `\nIt corrects ${c.corrects.spent} ${c.corrects.currency}, which count against no limit any more.`;
        const open = !c.minutes && c.minutes_saved !== null ? `\nThe ${c.minutes_saved} minutes stay an estimate. To confirm them: memrain ledger confirm ${id} --minutes ${c.minutes_saved}` : "";
        return out(json, { action_id: id, confirmed: { amount: c.amount, minutes: c.minutes }, minutes_saved: c.minutes_saved }, `${c.summary}\nconfirmed${c.status === "reversed" ? " as undone" : ""}: ${what}${freed}${open}`);
      }
      if (sub !== undefined) return fail("ledger", `unknown subcommand '${sub}' (confirm)`, json);
      const since = parseSinceDays(o.values.get("--since"), "ledger");
      const counterparty = o.values.get("--counterparty")?.trim() || undefined;
      const before = o.values.get("--before");
      if (o.flags.has("--entries")) {
        const limit = Number(o.values.get("--limit") ?? 50);
        if (!Number.isInteger(limit) || limit < 1 || limit > 500) return fail("ledger", "--limit must be 1-500", json);
        const rows = await ledgerEntries(e, HOST, { since, limit, ...(counterparty ? { counterparty } : {}), ...(before ? { before } : {}) });
        return out(json, { entries: rows }, rows.map((r) => `${r.happened_at} ${r.action_id} ${r.verb} ${r.status} ${r.summary}`).join("\n") || "no actions");
      }
      const t = await ledgerTotals(e, HOST, since, counterparty ? { counterparty } : {});
      return out(json, t, JSON.stringify(t, null, 2));
    }
    // policy
    if (sub === undefined || sub === "list") {
      const rules = await readRules(e, null, true);
      const line = (r: PolicyRule) => {
        const by = silencedBy(r, rules);
        return `${named(r)}${r.note ? ` (${r.note})` : ""}${by ? `; never decides: rule ${by.id} comes first` : ""}`;
      };
      return out(json, { rules }, rules.map(line).join("\n") || "no rules: each app follows its own approvals. For a ready set: memrain policy preset");
    }
    if (sub === "preset") {
      const name = o.positional[1];
      if (name === undefined) return out(json, { presets: POLICY_PRESETS.map(({ name: n, summary }) => ({ name: n, summary })) }, POLICY_PRESETS.map((p) => `${p.name}: ${p.summary}`).join("\n"));
      const set = await applyPreset(e, name);
      if (set === null) return fail("policy", `no ready set '${name}' (${POLICY_PRESETS.map((p) => p.name).join(", ")})`, json);
      return out(json, { preset: name, rule_ids: set.rules.map((r) => r.id), retired: set.retired }, `${name} is in place:\n${set.rules.map(named).join("\n")}\nYour own rules stay. Of two rules about the same thing the stricter one answers.`);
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
      const free = o.flags.has("--without-asking");
      if (free && decision !== "allow") return fail("policy", "--without-asking goes with allow", json);
      const to = o.values.get("--to");
      if (to !== undefined && !isRecipientClass(to)) return fail("policy", "--to takes self, household, known or new", json);
      const capRaw = o.values.get("--cap") ?? (o.values.get("--usd") !== undefined ? `${o.values.get("--usd")} USD` : undefined);
      const cap = capRaw === undefined ? null : parseMoney(capRaw);
      if (capRaw !== undefined && cap === null) return fail("policy", "--cap takes an amount and currency, e.g. \"50 USD\"", json);
      const b = budget === undefined ? null : parseBudget(budget);
      if (budget !== undefined && b === null) return fail("policy", "--budget takes e.g. \"100 USD/month\" (day, week or month)", json);
      if (cap && b && cap.currency !== b.currency) return fail("policy", "--cap and --budget must use one currency", json);
      const r = await addRule(e, {
        verb, decision, merchant: o.values.get("--merchant") ?? null, recipient: (to as never) ?? null,
        currency: cap?.currency ?? b?.currency ?? null, max_amount: cap?.value ?? null,
        budget_window: b?.window ?? null, budget_amount: b?.value ?? null, enforce: o.flags.has("--enforce"),
        member_id: null, note: o.values.get("--note") ?? null,
        approval: free ? "none" : "default",
      }, "host-cli");
      const ids = (rules: readonly PolicyRule[]) => rules.map((x) => x.id);
      return out(json, { rule_id: r.id, replaced: ids(r.replaced), answers_first: ids(r.first), decides: r.silenced_by === null, no_longer_decide: ids(r.silences) }, [
        `added ${named(r.rule)}`,
        ...(r.replaced.length > 0 ? [`It takes the place of ${listed(r.replaced)}`] : []),
        ...(r.silenced_by !== null ? [`It never decides: rule ${r.silenced_by.id} comes first everywhere. Retire it with memrain policy retire ${r.silenced_by.id} if the new one should count.`]
          : r.first.length > 0 ? [`These rules answer before it where both apply: ${listed(r.first)}`] : []),
        ...(r.silences.length > 0 ? [`These rules no longer decide anything, because the new one comes first: ${listed(r.silences)}`] : []),
      ].join("\n"));
    }
    return fail("policy", `unknown subcommand '${sub}' (list, add, retire, preset)`, json);
  });
}
