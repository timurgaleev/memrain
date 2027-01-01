/**
 * Ready sets of agent policy rules, for an owner who does not want to write
 * each rule by hand. A set is put in place beside the owner's own rules and
 * takes the place of the set before it; the owner's rules stay, and of two
 * rules about the same thing the stricter one answers (policy.ts). A rule the
 * owner adds later takes the place of the set's rule about the same thing.
 */
import type { Engine } from "../engine/interface.ts";
import { addedRule, BUDGET_LOCK, type NewRule, type PolicyRule } from "./policy.ts";

const rule = (verb: string, decision: PolicyRule["decision"], over: Partial<NewRule> = {}): NewRule => ({
  verb, decision, merchant: null, recipient: null, currency: null, max_amount: null, budget_window: null, budget_amount: null,
  enforce: false, member_id: null, approval: "default", ...over,
});

export const POLICY_PRESETS: ReadonlyArray<{ name: string; summary: string; rules: readonly NewRule[] }> = [
  { name: "ask-first", summary: "Agents ask before every outside action.", rules: [rule("any", "ask")] },
  {
    name: "draft-only",
    summary: "Agents prepare things and never send, publish, pay or call. They ask before anything else.",
    rules: [...["send", "publish", "spend", "call"].map((v) => rule(v, "deny")), rule("any", "ask")],
  },
  {
    name: "only-me",
    summary: "Agents may do what reaches only you, like a mail to yourself. They ask before anything else, and before money or an account is touched.",
    rules: [rule("any", "allow", { recipient: "self" }), rule("any", "ask")],
  },
];

/** created_by of a rule that came from a set. */
const fromPreset = (name: string) => `preset:${name}`;

/** The set in place and its live rules; `complete` is false once the owner changed or removed one of them. Null without a set. */
export async function presetInPlace(engine: Engine): Promise<{ name: string; complete: boolean; rule_ids: number[] } | null> {
  const rows = (await engine.query<{ id: number; created_by: string }>(
    `SELECT id::int AS id, created_by FROM agent_policy_rules WHERE retired_at IS NULL AND created_by = ANY($1::text[]) ORDER BY id`, [POLICY_PRESETS.map((p) => fromPreset(p.name))])).rows;
  const preset = POLICY_PRESETS.find((p) => fromPreset(p.name) === rows[0]?.created_by);
  return preset === undefined ? null : { name: preset.name, complete: rows.length === preset.rules.length, rule_ids: rows.map((r) => r.id) };
}

/** The owner puts a set in place. Returns its rules and how many rules of the set before it went. Null for an unknown name. */
export async function applyPreset(engine: Engine, name: string): Promise<{ rules: PolicyRule[]; retired: number } | null> {
  const preset = POLICY_PRESETS.find((p) => p.name === name);
  if (preset === undefined) return null;
  return engine.transaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [BUDGET_LOCK]);
    const gone = await tx.query(`UPDATE agent_policy_rules SET retired_at = now() WHERE retired_at IS NULL AND created_by = ANY($1::text[]) RETURNING id`, [POLICY_PRESETS.map((p) => fromPreset(p.name))]);
    const rules: PolicyRule[] = [];
    for (const r of preset.rules) rules.push(await addedRule(tx, r, fromPreset(name)));
    return { rules, retired: gone.rows.length };
  });
}
