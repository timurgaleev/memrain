// "What apps may do" in words (admin/src/lib/agent-rules.ts): a rule must read as what the server answers for it.
import { describe, expect, test } from "bun:test";
import { actionFacts, ASKS_EACH_TIME, confirmable, findingText, ruleText, SETS, skillBadge, VERB_CHOICES, type AgentAction, type RuleAsked, type SkillRow } from "../admin/src/lib/agent-rules.ts";
import { AGENT_VERBS, decide, type AgentVerb, type PolicyRule } from "../src/core/actions/policy.ts";
import { POLICY_PRESETS } from "../src/core/actions/presets.ts";

const rule = (over: Partial<RuleAsked>): RuleAsked => ({
  verb: "send", decision: "allow", merchant: null, recipient: null, currency: null, max_amount: null, budget_window: null, budget_amount: null, enforce: false, approval: "default", ...over,
});
const action = (over: Partial<AgentAction>): AgentAction => ({
  action_id: "act_1", verb: "spend", status: "done", summary: "Paid", counterparty: null, harness: null, currency: null, spent: null, saved: null, saved_period: null,
  claim_basis: "estimated", minutes_saved: null, minutes_confirmed: false, superseded_by: null, hold_amount: null, happened_at: "2026-11-09T09:00:00Z", ...over,
});

describe("a rule in words", () => {
  test("says what, to whom, where, how much and who is asked", () => {
    for (const [over, text] of [
      [{ decision: "deny" }, "Apps never send messages."],
      [{ decision: "ask", recipient: "new" }, "Apps ask you before they send messages to new people."],
      [{}, "Apps may send messages. If it costs money, they ask you."],
      [{ verb: "any", recipient: "self" }, "Apps may do anything outside Memrain that reaches only you. For money and accounts they still ask you each time."],
      [{ verb: "book", recipient: "household", merchant: "Acme" }, "Apps may make bookings for your household at Acme. They still ask you each time."],
      [{ verb: "spend", merchant: "Acme", currency: "EUR", max_amount: 20, budget_window: "month", budget_amount: 1000, approval: "none" },
        "Apps may spend money at Acme, up to 20 EUR each time and up to 1,000 EUR a month, without asking you. Above that they ask you."],
      [{ verb: "book", currency: "EUR", budget_window: "week", budget_amount: 50, enforce: true }, "Apps may make bookings, up to 50 EUR a week. More than 50 EUR a week is refused."],
      [{ verb: "book", currency: "EUR", max_amount: 20, budget_window: "week", budget_amount: 50, enforce: true },
        "Apps may make bookings, up to 20 EUR each time and up to 50 EUR a week. Above 20 EUR they ask you. More than 50 EUR a week is refused."],
      [{ verb: "spend", currency: "EUR", budget_window: "week", budget_amount: 50, enforce: true },
        "Apps may spend money, up to 50 EUR a week. They still ask you each time. More than 50 EUR a week is refused."],
      [{ verb: "spend", decision: "ask", currency: "EUR", budget_window: "day", budget_amount: 5, enforce: true }, "Apps ask you before they spend money. More than 5 EUR a day is refused."],
    ] as const) expect(ruleText(rule(over))).toBe(text);
  });

  test("names every kind the server knows, and the kinds that still ask are the server's", () => {
    expect(VERB_CHOICES.map(([v]) => v).sort()).toEqual([...AGENT_VERBS, "any"].sort());
    const asks = (verb: AgentVerb) => decide([{ ...rule({ verb }), id: 1, note: null } as PolicyRule], { verb }).requires_approval;
    expect(AGENT_VERBS.filter(asks).sort()).toEqual([...ASKS_EACH_TIME].sort() as AgentVerb[]);
    expect(SETS.map((s) => s.id)).toEqual(POLICY_PRESETS.map((p) => p.name));
  });
});

describe("an action in words", () => {
  test("an app's figure is called that until the owner confirms it", () => {
    expect(actionFacts(action({ counterparty: "Acme", harness: "claude", currency: "EUR", spent: 20, saved: 5, saved_period: "monthly", minutes_saved: 15 })))
      .toEqual(["Done", "Acme", "by claude", "spent 20 EUR, saved 5 EUR a month (the app's own figure)", "saved 15 minutes (the app's own figure)"]);
    expect(actionFacts(action({ currency: "EUR", spent: 20, claim_basis: "confirmed", minutes_saved: 1, minutes_confirmed: true }))).toEqual(["Done", "spent 20 EUR (confirmed)", "saved 1 minute (confirmed)"]);
    expect(actionFacts(action({ currency: "EUR", spent: 0, corrects: { spent: 100, currency: "EUR" } })))
      .toEqual(["Done", "corrects 100 EUR to 0 EUR and frees the limit once it is confirmed", "spent 0 EUR (the app's own figure)"]);
    expect(actionFacts(action({ status: "reserved", currency: "EUR", hold_amount: 30 }))).toEqual(["Started, no result reported yet", "30 EUR set aside"]);
  });

  test("only what is done or undone, reported and not yet confirmed can be confirmed, with the minutes shown", () => {
    expect(confirmable(action({ minutes_saved: 15 }))).toEqual({ minutes: 15 });
    expect(confirmable(action({ spent: 20, minutes_saved: 15, minutes_confirmed: true }))).toEqual({});
    expect(confirmable(action({ status: "reversed", spent: 20 }))).toEqual({ undone: true });
    for (const over of [{}, { spent: 20, claim_basis: "confirmed" }, { spent: 20, claim_basis: "none" }, { status: "reversed", minutes_saved: 5 }, { status: "proposed", spent: 20 }, { spent: 20, superseded_by: "act_2" }]) {
      expect({ over, can: confirmable(action(over)) }).toEqual({ over, can: null });
    }
  });
});

test("a skill waits for its owner, and the check speaks plainly", () => {
  const skill: SkillRow = { name: "x", description: "", live: null, latest: { version: 1, state: "checked", at: "2026-11-09T09:00:00Z" }, waiting: true, can_undo: false };
  expect(skillBadge(skill).text).toBe("Waits for you");
  expect(skillBadge({ ...skill, waiting: false, live: 1 })).toEqual({ text: "On", on: true });
  expect(findingText({ rule: "steering", detail: "tells the agent to act without the user", line: 7 })).toBe("Line 7: It tells the agent to act without the user.");
  expect(findingText({ rule: "secret", detail: "1 value(s)" })).toBe("It holds something that looks like a password or a key.");
  expect(findingText({ rule: "unknown-tool", detail: "no tool called x" })).toBe("No tool called x.");
});
