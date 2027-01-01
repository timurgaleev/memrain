/**
 * The agent action policy and ledger: the decision table, the budget hold
 * (two agents never both take the last of a budget), exact ledger totals,
 * who reads which actions, and the value card.
 * Value: protects=an agent asks before an action the owner did not allow, and a budget is never overrun by two
 * agents at once; fails_when=a less specific rule beats a more specific one, an amount over a cap is allowed, two
 * concurrent holds both fit the last unit, totals mix claim bases, or a member reads another member's actions;
 * why_new=new tables and ops; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { addRule, decide, readRules, retireRule, type PolicyQuestion, type PolicyRule } from "../src/core/actions/policy.ts";
import { checkPolicy, confirmAction, ledgerEntries, ledgerTotals, logAction, policyReserve, type LedgerCaller } from "../src/core/actions/ledger.ts";
import { buildValueCard, renderValueCard } from "../src/core/actions/value-card.ts";

setDefaultTimeout(60_000);

const rule = (over: Partial<PolicyRule>): PolicyRule => ({
  id: 1, verb: "spend", decision: "allow", merchant: null, recipient: null, currency: null, max_amount: null,
  budget_window: null, budget_amount: null, enforce: false, member_id: null, note: null, approval: "none", ...over,
});

describe("policy decision table", () => {
  it("with no rule at all the app's own approvals decide; a policy that says nothing about the action asks", () => {
    const none = decide([], { verb: "send" });
    expect([none.decision, none.requires_approval]).toEqual(["none", false]);
    expect(none.reason).toContain("own approvals");
    const other = decide([rule({ id: 1, verb: "spend" })], { verb: "send" });
    expect([other.decision, other.requires_approval]).toEqual(["none", true]);
  });

  it("an allow for money or an account asks each time unless the owner said without asking", () => {
    const rules = [rule({ id: 1, verb: "any", approval: "default" })];
    for (const verb of ["spend", "cancel", "sign_up", "dispute"] as const) {
      const a = decide(rules, { verb });
      expect([verb, a.decision, a.requires_approval]).toEqual([verb, "allow", true]);
      expect(a.reason).toContain("each time");
    }
    expect(decide(rules, { verb: "send" }).requires_approval).toBe(false);
    expect(decide([rule({ id: 1 })], { verb: "spend" }).requires_approval).toBe(false);
    // Of two equal allows the one that asks answers, and a merchant left out never hides a rule that asks.
    expect(decide([rule({ id: 1 }), rule({ id: 2, approval: "default" })], { verb: "spend" }).rule?.id).toBe(2);
    const shop = [rule({ id: 1 }), rule({ id: 2, merchant: "Acme", approval: "default" })];
    expect(decide(shop, { verb: "spend" }).requires_approval).toBe(true);
    expect(decide(shop, { verb: "spend", merchant: "Other" }).requires_approval).toBe(false);
  });

  it("an amount asks each time whatever the app calls the action, unless the owner set a limit of their own", () => {
    const own = [rule({ id: 1, verb: "any", recipient: "self", approval: "default" }), rule({ id: 2, verb: "any", decision: "ask" })];
    const asks = (rules: PolicyRule[], verb: PolicyQuestion["verb"], value?: number) => decide(rules, { verb, to: "self", ...(value === undefined ? {} : { amount: { value, currency: "EUR" } }) }).requires_approval;
    for (const verb of ["spend", "renew", "book", "use", "return", "submit", "other"] as const) expect([verb, asks(own, verb, 500)]).toEqual([verb, true]);
    expect([asks(own, "renew"), asks(own, "book"), asks(own, "send"), asks(own, "use", 0)]).toEqual([true, true, false, false]);
    for (const limit of [{ max_amount: 100 }, { budget_window: "month", budget_amount: 100 }] as const) {
      const limited = (verb: PolicyRule["verb"]) => [rule({ id: 1, verb, currency: "EUR", approval: "default", ...limit })];
      expect([asks(limited("book"), "book", 80), asks(limited("use"), "use", 80), asks(limited("spend"), "spend", 80)]).toEqual([false, false, true]);
    }
  });

  it("a rule with a limit asks while the amount is missing, and says so", () => {
    for (const limit of [{ max_amount: 50 }, { budget_window: "month", budget_amount: 50 }] as const) {
      const rules = [rule({ id: 1, currency: "EUR", ...limit })];
      const a = decide(rules, { verb: "spend" });
      expect([a.decision, a.requires_approval, a.rule?.id]).toEqual(["ask", true, 1]);
      expect(a.reason).toContain("the amount is missing");
      expect(decide(rules, { verb: "spend", amount: { value: 0, currency: "EUR" } }).decision).toBe("allow");
    }
  });

  it("names the shops the owner closed when the app names another one", () => {
    const rules = [rule({ id: 1 }), rule({ id: 2, decision: "deny", merchant: "Amazon" }), rule({ id: 3, verb: "send", decision: "deny", merchant: "Mailer" })];
    const a = decide(rules, { verb: "spend", merchant: "Amazon.de" });
    expect(a.decision).toBe("allow");
    expect(a.reason).toContain("Never at Amazon:");
    // A rule about this very shop needs no reminder.
    expect(decide([...rules, rule({ id: 4, merchant: "Acme" })], { verb: "spend", merchant: "Acme" }).reason).not.toContain("Never at");
  });

  it("the most specific rule wins; among equals the strictest", () => {
    const rules = [
      rule({ id: 1, verb: "any", decision: "deny" }),
      rule({ id: 2, verb: "spend", decision: "allow" }),
      rule({ id: 3, verb: "spend", decision: "ask", merchant: "Acme" }),
      rule({ id: 4, verb: "spend", decision: "deny", merchant: "acme" }),
      rule({ id: 5, verb: "spend", decision: "allow", member_id: "bob" }),
    ];
    expect(decide(rules.slice(0, 2), { verb: "spend" }).rule?.id).toBe(2);
    expect(decide(rules.slice(0, 2), { verb: "send" }).decision).toBe("deny");
    const acme = decide(rules.slice(0, 4), { verb: "spend", merchant: "ACME " });
    expect([acme.decision, acme.rule?.id]).toEqual(["deny", 4]);
    expect(decide(rules, { verb: "spend", merchant: "acme" }).rule?.id).toBe(5);
  });

  it("an amount over the cap, or in another currency, turns allow into ask", () => {
    const rules = [rule({ id: 7, currency: "USD", max_amount: 50 })];
    expect(decide(rules, { verb: "spend", amount: { value: 50, currency: "USD" } }).decision).toBe("allow");
    expect(decide(rules, { verb: "spend", amount: { value: 50.01, currency: "USD" } }).decision).toBe("ask");
    expect(decide(rules, { verb: "spend", amount: { value: 10, currency: "EUR" } }).decision).toBe("ask");
  });

  it("a rule with a budget still decides: a budget deny is a deny", () => {
    const rules = [rule({ id: 1, decision: "deny", currency: "USD", budget_window: "day", budget_amount: 0 })];
    const a = decide(rules, { verb: "spend", amount: { value: 1, currency: "USD" } });
    expect([a.decision, a.budgets.length]).toEqual(["deny", 1]);
  });

  it("a budget rule in one currency does not allow another", () => {
    const rules = [rule({ id: 3, currency: "USD", budget_window: "month", budget_amount: 100 })];
    expect(decide(rules, { verb: "spend", amount: { value: 5, currency: "USD" } }).decision).toBe("allow");
    expect(decide(rules, { verb: "spend", amount: { value: 5, currency: "EUR" } }).decision).toBe("ask");
  });

  it("a recipient rule only covers that recipient", () => {
    const rules = [rule({ id: 1, verb: "send", decision: "allow", recipient: "self" }), rule({ id: 2, verb: "send", decision: "ask" })];
    expect(decide(rules, { verb: "send", to: "self" }).decision).toBe("allow");
    expect(decide(rules, { verb: "send", to: "new" }).decision).toBe("ask");
  });

  it("a missing recipient or merchant a stricter rule names turns allow into ask", () => {
    const send = [rule({ id: 1, verb: "send" }), rule({ id: 2, verb: "send", decision: "ask", recipient: "new" })];
    const noTo = decide(send, { verb: "send" });
    expect([noTo.decision, noTo.requires_approval, noTo.rule?.id]).toEqual(["ask", true, 1]);
    expect(noTo.reason).toContain("`to`");
    expect(decide(send, { verb: "send", to: "known" }).decision).toBe("allow");

    const shop = [rule({ id: 1 }), rule({ id: 2, decision: "deny", merchant: "Acme" })];
    const noMerchant = decide(shop, { verb: "spend", merchant: " " });
    expect(noMerchant.decision).toBe("ask");
    expect(noMerchant.reason).toContain("`merchant`");
    expect(decide(shop, { verb: "spend", merchant: "Other" }).decision).toBe("allow");
    expect(decide(shop, { verb: "spend", merchant: "acme" }).decision).toBe("deny");

    // Both missing: only the two together reach the deny.
    const both = [rule({ id: 1 }), rule({ id: 2, decision: "deny", merchant: "Acme", recipient: "new" })];
    expect(decide(both, { verb: "spend" }).decision).toBe("ask");
    expect(decide(both, { verb: "spend", to: "self" }).decision).toBe("allow");
  });

  it("a missing detail that cannot make the answer stricter leaves allow alone", () => {
    const laxer = [rule({ id: 1, verb: "send" }), rule({ id: 2, verb: "send", recipient: "self" })];
    expect(decide(laxer, { verb: "send" }).decision).toBe("allow");
    // An allow that names the caller beats a general rule about new recipients.
    const outranked = [rule({ id: 1, verb: "send", member_id: "bob" }), rule({ id: 2, verb: "send", decision: "ask", recipient: "new" })];
    expect(decide(outranked, { verb: "send" }).decision).toBe("allow");
    expect(decide([rule({ id: 1 }), rule({ id: 2, verb: "send", decision: "deny", recipient: "new" })], { verb: "spend" }).decision).toBe("allow");
  });

  it("a merchant's cap or budget counts as stricter when the merchant is missing", () => {
    const cap = [rule({ id: 1 }), rule({ id: 2, merchant: "Acme", currency: "USD", max_amount: 10 })];
    expect(decide(cap, { verb: "spend", amount: { value: 50, currency: "USD" } }).decision).toBe("ask");
    expect(decide(cap, { verb: "spend", amount: { value: 5, currency: "USD" } }).decision).toBe("allow");
    const budget = [rule({ id: 1 }), rule({ id: 2, merchant: "Acme", currency: "USD", budget_window: "month", budget_amount: 30, enforce: true })];
    expect(decide(budget, { verb: "spend", amount: { value: 5, currency: "USD" } }).decision).toBe("ask");
    expect(decide(budget, { verb: "spend", amount: { value: 5, currency: "USD" }, merchant: "Other" }).decision).toBe("allow");
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`agent ledger (${name})`, () => {
  const owner = (over: Partial<LedgerCaller> = {}): LedgerCaller => ({ principal: "pat:1", member: null, owner: true, readSources: undefined, writeSource: "default", ...over });
  const spend = { verb: "spend", decision: "allow", merchant: null, recipient: null, currency: null, max_amount: null, budget_window: null, budget_amount: null, enforce: false, member_id: null, approval: "none" } as const;

  it("a new rule takes the place of the one it restates, and says which rules still answer first", async () => {
    const db = await open();
    const e = db.storage.engine();
    const live = async () => (await readRules(e, null, true)).map((r) => r.id);
    const ask = async (value: number, merchant = "Other") => decide(await readRules(e, null), { verb: "spend", merchant, amount: { value, currency: "USD" } }).decision;
    try {
      await e.query(`INSERT INTO members (id) VALUES ('ann')`);
      const high = await addRule(e, { ...spend, currency: "USD", max_amount: 200 }, "test");
      const low = await addRule(e, { ...spend, currency: "USD", max_amount: 50 }, "test");
      expect(low.replaced.map((r) => r.id)).toEqual([high.id]);
      expect([await ask(50), await ask(120)]).toEqual(["allow", "ask"]);

      // Another merchant, recipient, member or verb is another subject: nothing is replaced.
      const deny = await addRule(e, { ...spend, decision: "deny", merchant: "Acme" }, "test");
      const ann = await addRule(e, { ...spend, member_id: "ann" }, "test");
      const any = await addRule(e, { ...spend, verb: "any", decision: "ask" }, "test");
      expect([deny.replaced, ann.replaced, any.replaced]).toEqual([[], [], []]);
      expect(await live()).toEqual([low.id, deny.id, ann.id, any.id]);
      // The general ask is told which rules come before it.
      expect(any.first.map((r) => r.id)).toEqual([low.id, deny.id, ann.id]);
      expect(any.silenced_by).toBeNull();

      // An allow after a deny about the same merchant takes its place.
      const allow = await addRule(e, { ...spend, merchant: " ACME " }, "test");
      expect(allow.replaced.map((r) => r.id)).toEqual([deny.id]);
      expect(await ask(500, "acme")).toBe("allow");

      // A budget the new rule does not repeat stays, and the new rule is said to change nothing.
      const budget = await addRule(e, { ...spend, merchant: "Shop", currency: "USD", budget_window: "month", budget_amount: 30, enforce: true }, "test");
      const plain = await addRule(e, { ...spend, merchant: "Shop" }, "test");
      expect([plain.replaced, plain.silenced_by?.id, plain.first.map((r) => r.id)]).toEqual([[], budget.id, [budget.id, ann.id].sort((a, b) => a - b)]);
      const retired = await e.query<{ id: number }>("SELECT id::int AS id FROM agent_policy_rules WHERE retired_at IS NOT NULL ORDER BY id");
      expect(retired.rows.map((r) => r.id)).toEqual([high.id, deny.id]);
    } finally {
      await db.close();
    }
  });

  it("a hold is approved by policy only when the rule lets the agent act without asking", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await addRule(e, { ...spend, approval: "default" }, "test");
      const r = await policyReserve(e, owner(), { verb: "spend", amount: { value: 5, currency: "USD" }, summary: "ink" });
      expect([r.policy.decision, r.policy.requires_approval]).toEqual(["allow", true]);
      expect((await e.query<{ approval_by: string }>("SELECT approval_by FROM agent_actions WHERE action_id = $1", [r.reserved!.action_id])).rows[0]!.approval_by).toBe("none");
    } finally {
      await db.close();
    }
  });

  it("a hold whose merchant is missing is not recorded as approved by policy when a merchant rule could deny it", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      const general = { verb: "spend", decision: "allow", merchant: null, recipient: null, currency: null, max_amount: null, budget_window: null, budget_amount: null, enforce: false, member_id: null, approval: "none" } as const;
      await addRule(e, general, "test");
      await addRule(e, { ...general, decision: "deny", merchant: "Acme" }, "test");
      const held = async (merchant?: string) => {
        const r = await policyReserve(e, owner(), { verb: "spend", amount: { value: 5, currency: "USD" }, summary: "ink", ...(merchant ? { merchant } : {}) });
        const row = await e.query<{ approval_by: string }>("SELECT approval_by FROM agent_actions WHERE action_id = $1", [r.reserved!.action_id]);
        return [r.policy.decision, row.rows[0]!.approval_by];
      };
      expect(await held()).toEqual(["ask", "none"]);
      expect(await held("Other")).toEqual(["allow", "policy"]);
    } finally {
      await db.close();
    }
  });

  it("holds the last unit of a budget once, settles holds, and totals by claim basis exactly", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(`INSERT INTO pages (slug, source_id, type, title, markdown_body, content_hash) VALUES ('receipts/ink', 'default', 'note', 'Ink receipt', 'paid 12.50', 'h1')`);
      const allow = await addRule(e, { verb: "spend", decision: "allow", merchant: null, recipient: null, currency: "USD", max_amount: 100, budget_window: null, budget_amount: null, enforce: false, member_id: null, approval: "none" }, "test");
      const budget = await addRule(e, { verb: "spend", decision: "allow", merchant: null, recipient: null, currency: "USD", max_amount: null, budget_window: "month", budget_amount: 30, enforce: true, member_id: null, approval: "none" }, "test");
      expect((await readRules(e, null)).map((r) => r.id)).toEqual([allow.id, budget.id]);

      const a = owner({ principal: "pat:a" });
      const b = owner({ principal: "pat:b" });
      const first = await policyReserve(e, a, { verb: "spend", amount: { value: 20, currency: "USD" }, summary: "ink" });
      expect(first.policy.decision).toBe("allow");
      expect(first.reserved?.amount).toBe(20);
      // Two agents race for the last 10: exactly one gets it.
      const race = await Promise.allSettled([
        policyReserve(e, a, { verb: "spend", amount: { value: 10, currency: "USD" }, summary: "paper" }),
        policyReserve(e, b, { verb: "spend", amount: { value: 10, currency: "USD" }, summary: "toner" }),
      ]);
      expect(race.filter((r) => r.status === "fulfilled").length).toBe(1);
      const refused = race.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(String(refused.reason)).toContain("budget");
      // A replay of the same request returns the same hold.
      const r1 = await policyReserve(e, b, { verb: "spend", amount: { value: 0, currency: "USD" }, summary: "zero", request_id: "req-00000001" });
      const r2 = await policyReserve(e, b, { verb: "spend", amount: { value: 0, currency: "USD" }, summary: "zero", request_id: "req-00000001" });
      expect(r2.replayed).toBe(true);
      expect(r2.reserved?.action_id).toBe(r1.reserved!.action_id);

      // Settle the first hold with an evidenced amount, log a saving that is estimated.
      const settled = await logAction(e, a, { verb: "spend", action_id: first.reserved!.action_id, spent: 12.5, currency: "USD", evidence: ["receipts/ink"], minutes_saved: 10 });
      expect(settled.claim_basis).toBe("evidenced");
      await expect(logAction(e, a, { verb: "cancel", summary: "no proof", saved: 5, saved_period: "monthly", currency: "USD" })).rejects.toThrow("evidence");
      const cancel = await logAction(e, a, { verb: "cancel", summary: "cancelled a trial", saved: 9.99, saved_period: "monthly", currency: "usd", estimated: true, minutes_saved: 5 });
      expect(await confirmAction(e, cancel.action_id as string, 5)).toMatchObject({ amount: true, minutes: true });

      const t = await ledgerTotals(e, owner(), new Date(Date.now() - 86_400_000));
      expect(t.actions).toBe(2);
      expect(t.by_verb).toEqual({ spend: 1, cancel: 1 });
      expect(t.minutes_saved).toEqual({ confirmed: 5, estimated: 10 });
      expect(t.money).toEqual([{ currency: "USD", spent: { evidenced: 12.5 }, saved: { monthly: { confirmed: 9.99 } } }]);
      expect(t.holds).toEqual([{ currency: "USD", amount: 10, count: 2 }]);

      // After settling, 12.50 spent + 10 held of 30: 7.50 left, so 8 is refused (enforced).
      await expect(policyReserve(e, a, { verb: "spend", amount: { value: 8, currency: "USD" }, summary: "more" })).rejects.toThrow("budget");
      expect(await retireRule(e, budget.id)).toBe(true);
      expect((await policyReserve(e, a, { verb: "spend", amount: { value: 8, currency: "USD" }, summary: "more" })).reserved?.amount).toBe(8);
    } finally {
      await db.close();
    }
  });

  const USD = (value: number) => ({ value, currency: "USD" });
  const day = () => new Date(Date.now() - 86_400_000);

  it("a retry gives the first answer, once; another content under the same request id is refused", async () => {
    const db = await open();
    const e = db.storage.engine();
    const a = owner();
    const rows = async () => (await e.query<{ n: number }>("SELECT count(*)::int AS n FROM agent_actions")).rows[0]!.n;
    try {
      const send = { verb: "send", summary: "the minutes", minutes_saved: 5, request_id: "req-send-0001" } as const;
      const both = await Promise.all([logAction(e, a, send), logAction(e, a, { ...send })]);
      expect(both[0].action_id).toBe(both[1].action_id);
      expect(both.filter((x) => x.replayed === true).length).toBe(1);
      expect(await rows()).toBe(1);
      await expect(logAction(e, a, { ...send, minutes_saved: 50 })).rejects.toThrow("another call");
      // Somebody else's credential may use the same id: it says nothing about this one.
      expect((await logAction(e, owner({ principal: "pat:2" }), send)).replayed).toBeUndefined();

      const hold = { verb: "spend", amount: USD(5), summary: "ink", request_id: "req-hold-0001" } as const;
      const [first, second] = await Promise.all([policyReserve(e, a, hold), policyReserve(e, a, { ...hold })]);
      expect(second.reserved?.action_id).toBe(first.reserved!.action_id);
      expect((await policyReserve(e, a, hold)).reserved?.action_id).toBe(first.reserved!.action_id);
      expect(await rows()).toBe(3);
      await expect(policyReserve(e, a, { ...hold, amount: USD(9) })).rejects.toThrow("another call");
      await expect(logAction(e, a, { ...send, request_id: "req-hold-0001" })).rejects.toThrow("another call");

      // A settle whose answer was lost can be sent again; another settle of the same hold cannot.
      const settle = { verb: "spend", action_id: first.reserved!.action_id, spent: 4, currency: "USD", estimated: true } as const;
      await logAction(e, a, settle);
      const again = await logAction(e, a, settle);
      expect([again.replayed, again.status]).toEqual([true, "done"]);
      await expect(logAction(e, a, { ...settle, spent: 3 })).rejects.toThrow("already done");

      // A request from before the content was kept replays as it did.
      await e.query("UPDATE agent_actions SET request_hash = NULL WHERE request_id = 'req-send-0001'");
      expect((await logAction(e, a, { ...send, minutes_saved: 50 })).replayed).toBe(true);
    } finally {
      await db.close();
    }
  });

  it("an expired hold freed its budget: it is not settled as spent, and the totals show it", async () => {
    const db = await open();
    const e = db.storage.engine();
    const a = owner();
    try {
      const held = async (summary: string) => (await policyReserve(e, a, { verb: "spend", amount: USD(5), summary })).reserved!.action_id;
      const [late, dropped, live] = [await held("late"), await held("dropped"), await held("live")];
      await e.query("UPDATE agent_actions SET hold_expires_at = now() - interval '1 minute' WHERE action_id = ANY($1::text[])", [[late, dropped]]);
      const t = await ledgerTotals(e, a, day());
      expect([t.holds, t.holds_expired]).toEqual([[{ currency: "USD", amount: 5, count: 1 }], 2]);
      await expect(logAction(e, a, { verb: "spend", action_id: late, spent: 5, currency: "USD", estimated: true })).rejects.toThrow("expired");
      expect((await logAction(e, a, { verb: "spend", action_id: dropped, status: "cancelled" })).status).toBe("cancelled");
      expect((await logAction(e, a, { verb: "spend", action_id: live, spent: 5, currency: "USD", estimated: true })).status).toBe("done");
      expect((await ledgerTotals(e, a, day())).holds_expired).toBe(1);
    } finally {
      await db.close();
    }
  });

  it("a hold goes to an end state only: calling it proposed never frees its budget nor lets an expired one be spent", async () => {
    const db = await open();
    const e = db.storage.engine();
    const a = owner();
    try {
      await addRule(e, { ...spend, currency: "USD", budget_window: "month", budget_amount: 100, enforce: true }, "test");
      const hold = async (summary: string) => (await policyReserve(e, a, { verb: "spend", amount: USD(100), summary })).reserved!.action_id;
      const parked = async (action_id: string) => logAction(e, a, { verb: "spend", action_id, status: "proposed" });
      const first = await hold("a chair");
      await expect(parked(first)).rejects.toThrow("done, failed or cancelled");
      // The hold stands, so a second one finds no room.
      await expect(hold("another chair")).rejects.toThrow("0 USD left");
      await e.query("UPDATE agent_actions SET hold_expires_at = now() - interval '1 minute' WHERE action_id = $1", [first]);
      await expect(parked(first)).rejects.toThrow("done, failed or cancelled");
      await expect(logAction(e, a, { verb: "spend", action_id: first, spent: 100, currency: "USD", estimated: true })).rejects.toThrow("expired");
      // A proposed action ends the same way.
      const plan = (await logAction(e, a, { verb: "send", summary: "a mail", status: "proposed" })).action_id as string;
      await expect(logAction(e, a, { verb: "send", action_id: plan, status: "proposed" })).rejects.toThrow("done, failed or cancelled");
      expect((await logAction(e, a, { verb: "send", action_id: plan })).status).toBe("done");
    } finally {
      await db.close();
    }
  });

  it("a repeated reserve gives the first answer while its hold lives, and no hold once it ran out", async () => {
    const db = await open();
    const e = db.storage.engine();
    const a = owner();
    try {
      await addRule(e, { ...spend, currency: "USD", budget_window: "month", budget_amount: 15 }, "test");
      const req = { verb: "spend", amount: USD(10), summary: "ink", request_id: "req-live-0001" } as const;
      const first = await policyReserve(e, a, req);
      expect(first.policy.decision).toBe("allow");
      const again = await policyReserve(e, a, req);
      expect([again.policy.decision, again.reserved, again.budgets]).toEqual(["allow", first.reserved, first.budgets]);
      // One that had no room the first time has none the second time either.
      const big = { ...req, amount: USD(20), request_id: "req-live-0002" };
      expect([(await policyReserve(e, a, big)).policy.decision, (await policyReserve(e, a, big)).policy.decision]).toEqual(["ask", "ask"]);
      const late = await policyReserve(e, a, req, new Date(Date.now() + 25 * 3600_000));
      expect([late.reserved, late.action]).toEqual([null, { action_id: first.reserved!.action_id, status: "expired" }]);
      expect(late.note).toContain("new request_id");
    } finally {
      await db.close();
    }
  });

  it("settling and reversing refuse a request id, as the action id is what a retry names", async () => {
    const db = await open();
    const e = db.storage.engine();
    const a = owner();
    try {
      const id = (await policyReserve(e, a, { verb: "spend", amount: USD(5), summary: "ink" })).reserved!.action_id;
      const settle = { verb: "spend", action_id: id, spent: 5, currency: "USD", estimated: true } as const;
      await expect(logAction(e, a, { ...settle, request_id: "req-settle-01" })).rejects.toThrow("request_id");
      expect((await logAction(e, a, settle)).status).toBe("done");
      await expect(logAction(e, a, { verb: "spend", action_id: id, status: "reversed", request_id: "req-settle-01" })).rejects.toThrow("request_id");
      expect((await logAction(e, a, { verb: "spend", action_id: id, status: "reversed" })).status).toBe("reversed");
    } finally {
      await db.close();
    }
  });

  it("a correction that drops the amount says so with a zero, which the owner can confirm", async () => {
    const db = await open();
    const e = db.storage.engine();
    const a = owner();
    try {
      await addRule(e, { ...spend, currency: "USD", budget_window: "month", budget_amount: 100 }, "test");
      const left = async () => (await checkPolicy(e, null, { verb: "spend" })).budgets[0]!.left;
      const bought = (await logAction(e, a, { verb: "spend", summary: "a chair", spent: 50, currency: "USD", estimated: true })).action_id as string;
      const fix = { verb: "spend", summary: "nothing was bought", supersedes: bought } as const;
      await expect(logAction(e, a, fix)).rejects.toThrow("50 USD");
      const fixed = (await logAction(e, a, { ...fix, spent: 0, currency: "USD", estimated: true })).action_id as string;
      expect(await left()).toBe(50);
      expect(await confirmAction(e, fixed)).toMatchObject({ amount: true });
      expect(await left()).toBe(100);
    } finally {
      await db.close();
    }
  });

  it("minutes count as confirmed only when the owner repeats the number", async () => {
    const db = await open();
    const e = db.storage.engine();
    const a = owner();
    try {
      await expect(logAction(e, a, { verb: "other", summary: "everything", minutes_saved: 481 })).rejects.toThrow("0 to 480");
      const id = (await logAction(e, a, { verb: "cancel", summary: "a trial", saved: 9, saved_period: "monthly", currency: "USD", estimated: true, minutes_saved: 90 })).action_id as string;
      const state = async () => {
        const t = await ledgerTotals(e, a, day());
        const row = (await e.query<{ approval_by: string }>("SELECT approval_by FROM agent_actions WHERE action_id = $1", [id])).rows[0]!;
        return [t.minutes_saved, t.money[0]!.saved, row.approval_by];
      };
      expect(await confirmAction(e, id)).toMatchObject({ amount: true, minutes: false, minutes_saved: 90 });
      // The amount is confirmed; the minutes wait, and nobody is said to have approved the action itself.
      expect(await state()).toEqual([{ confirmed: 0, estimated: 90 }, { monthly: { confirmed: 9 } }, "none"]);
      await expect(confirmAction(e, id, 60)).rejects.toThrow("90");
      expect(await confirmAction(e, id, 90)).toMatchObject({ amount: true, minutes: true });
      expect((await state())[0]).toEqual({ confirmed: 90, estimated: 0 });
      // An action with minutes only has nothing else to confirm.
      const only = (await logAction(e, a, { verb: "send", summary: "mail", minutes_saved: 3 })).action_id as string;
      await expect(confirmAction(e, only)).rejects.toThrow("3 minutes and no amount");
      expect(await confirmAction(e, "act_000000000000000000000000")).toBeNull();
    } finally {
      await db.close();
    }
  });

  it("a refund or a correction takes the first action out of the totals and the budget; both stay on file", async () => {
    const db = await open();
    const e = db.storage.engine();
    const ann = owner({ principal: "pat:ann", member: "ann", owner: false });
    const bob = owner({ principal: "pat:bob", member: "bob", owner: false });
    try {
      await e.query(`INSERT INTO members (id) VALUES ('ann'), ('bob')`);
      await addRule(e, { ...spend, currency: "USD", budget_window: "month", budget_amount: 100 }, "test");
      const buy = async (spent: number) => (await logAction(e, ann, { verb: "spend", summary: "a chair", counterparty: "Acme", spent, currency: "USD", estimated: true })).action_id as string;
      const left = async () => (await checkPolicy(e, null, { verb: "spend" })).budgets[0]!.left;
      const spent = async () => (await ledgerTotals(e, ann, day())).money;
      const [refunded, wrong] = [await buy(30), await buy(40)];
      await e.query("UPDATE agent_actions SET happened_at = now() - interval '2 hours' WHERE action_id = $1", [wrong]);
      expect(await left()).toBe(30);
      // Nobody else touches them.
      await expect(logAction(e, bob, { verb: "spend", action_id: refunded, status: "reversed" })).rejects.toThrow("no action");
      await expect(logAction(e, bob, { verb: "spend", summary: "x", supersedes: wrong, spent: 1, currency: "USD", estimated: true })).rejects.toThrow("no action");

      const undo = { verb: "spend", action_id: refunded, status: "reversed" } as const;
      expect(await logAction(e, ann, undo)).toMatchObject({ status: "reversed", note: expect.stringContaining("owner confirms") });
      expect((await logAction(e, ann, undo)).replayed).toBe(true);
      await expect(logAction(e, ann, { ...undo, action_id: wrong, spent: 5, currency: "USD", estimated: true })).rejects.toThrow("no amounts");
      // Another app of the same person may correct it, once. It counts on the day of the action it corrects.
      const fix = { verb: "spend", summary: "a chair, half price", counterparty: "Acme", supersedes: wrong, spent: 20, currency: "USD", estimated: true } as const;
      const fixed = (await logAction(e, { ...ann, principal: "pat:ann-phone" }, fix)).action_id as string;
      await expect(logAction(e, ann, fix)).rejects.toThrow("corrected");
      expect(await spent()).toEqual([{ currency: "USD", spent: { estimated: 20 }, saved: {} }]);
      // The ledger shows what the agent reports; the limit opens only when the owner confirms it.
      expect(await left()).toBe(30);
      expect(await confirmAction(e, refunded, undefined, "reversed")).toMatchObject({ amount: true });
      expect(await left()).toBe(60);
      expect(await confirmAction(e, fixed)).toMatchObject({ amount: true });
      expect(await left()).toBe(80);
      const entries = await ledgerEntries(e, ann, { since: day(), limit: 50 });
      expect(new Map(entries.map((r) => [r.action_id, [r.status, r.supersedes, r.superseded_by]]))).toEqual(new Map([
        [refunded, ["reversed", null, null]], [wrong, ["done", null, fixed]], [fixed, ["done", wrong, null]],
      ]));
      expect(entries.find((r) => r.action_id === fixed)!.happened_at).toBe(entries.find((r) => r.action_id === wrong)!.happened_at);
    } finally {
      await db.close();
    }
  });

  it("an agent cannot spend past a limit by reversing or correcting what it spent", async () => {
    const db = await open();
    const e = db.storage.engine();
    const ann = owner({ principal: "pat:ann", owner: false });
    try {
      await addRule(e, { ...spend, currency: "USD", budget_window: "month", budget_amount: 100, enforce: true }, "test");
      const buy = async (value: number, merchant = "Acme") => {
        const hold = await policyReserve(e, ann, { verb: "spend", amount: USD(value), summary: "a chair", merchant });
        return (await logAction(e, ann, { verb: "spend", action_id: hold.reserved!.action_id, spent: value, currency: "USD", estimated: true })).action_id as string;
      };
      const correct = (supersedes: string, over: Record<string, unknown>) => logAction(e, ann, { verb: "spend", summary: "a correction", counterparty: "Acme", supersedes, spent: 1, currency: "USD", estimated: true, ...over });
      const left = async (merchant?: string) => (await checkPolicy(e, null, { verb: "spend", ...(merchant ? { merchant } : {}) })).budgets.map((b) => b.left);
      const first = await buy(60);
      // The owner's confirmation of the purchase is not one of its refund.
      await confirmAction(e, first);
      await logAction(e, ann, { verb: "spend", action_id: first, status: "reversed" });
      await expect(buy(50)).rejects.toThrow("40 USD left");
      const second = await buy(40);
      // A lower amount, another currency and another kind of action free nothing either.
      const lower = (await correct(second, {})).action_id as string;
      expect(await left()).toEqual([0]);
      const other = (await correct(lower, { currency: "EUR" })).action_id as string;
      expect(await left()).toEqual([0]);
      await correct(other, { verb: "other", currency: "USD" });
      expect(await left()).toEqual([0]);
      // A higher amount counts as reported, without a person.
      await addRule(e, { ...spend, merchant: "Shop", currency: "USD", budget_window: "month", budget_amount: 100 }, "test");
      await correct((await logAction(e, ann, { verb: "spend", summary: "ink", counterparty: "Shop", spent: 10, currency: "USD", estimated: true })).action_id as string, { counterparty: "Shop", spent: 30 });
      expect(await left("Shop")).toEqual([0, 70]);
    } finally {
      await db.close();
    }
  });

  it("a purchase corrected more than once uses its highest unconfirmed amount once", async () => {
    const db = await open();
    const e = db.storage.engine();
    const a = owner();
    try {
      await addRule(e, { ...spend, currency: "USD", budget_window: "month", budget_amount: 200, enforce: true }, "test");
      const used = async () => (await checkPolicy(e, null, { verb: "spend" })).budgets[0]!.used;
      const log = async (spent: number, supersedes?: string) => (await logAction(e, a, { verb: "spend", summary: "a chair", spent, currency: "USD", estimated: true, ...(supersedes ? { supersedes } : {}) })).action_id as string;
      const low = await log(1, await log(100));
      expect(await used()).toBe(100);
      const last = await log(100, low);
      expect(await used()).toBe(100);
      await confirmAction(e, last);
      expect(await used()).toBe(100);
      // Down step by step it stays at the first amount, until the owner confirms the last one.
      const end = await log(1, await log(50, last));
      expect(await used()).toBe(100);
      await confirmAction(e, end);
      expect(await used()).toBe(1);
      // What the owner confirmed in between settles everything before it, and nothing after it.
      await log(30, end);
      expect(await used()).toBe(30);
    } finally {
      await db.close();
    }
  });

  it("answers what was spent at one place, and pages through the actions without a gap or a repeat", async () => {
    const db = await open();
    const e = db.storage.engine();
    const a = owner();
    try {
      for (const [who, spent] of [["Acme", 10], [" ACME ", 5], ["Shop", 7], ["Acme", 1]] as const) await logAction(e, a, { verb: "spend", summary: "x", counterparty: who, spent, currency: "USD", estimated: true });
      await logAction(e, a, { verb: "cancel", summary: "a trial", counterparty: "Acme", saved: 3, saved_period: "monthly", currency: "EUR", estimated: true });
      await logAction(e, a, { verb: "send", summary: "no counterparty" });
      const t = await ledgerTotals(e, a, day());
      expect(t.by_counterparty).toEqual([
        { counterparty: "Acme", actions: 4, spent: { USD: 16 }, saved: { "EUR monthly": 3 } },
        { counterparty: "Shop", actions: 1, spent: { USD: 7 }, saved: {} },
      ]);
      const acme = await ledgerTotals(e, a, day(), { counterparty: "acme" });
      expect([acme.actions, acme.by_verb]).toEqual([4, { cancel: 1, spend: 3 }]);
      expect((await ledgerEntries(e, a, { since: day(), limit: 50, counterparty: "shop" })).length).toBe(1);
      // All in one instant: the id keeps the order.
      await e.query("UPDATE agent_actions SET happened_at = date_trunc('second', now())");
      const seen: unknown[] = [];
      for (let before: string | undefined; ;) {
        const page = await ledgerEntries(e, a, { since: day(), limit: 2, ...(before ? { before } : {}) });
        if (page.length === 0) break;
        seen.push(...page.map((r) => r.action_id));
        before = page.at(-1)!.action_id as string;
      }
      expect([seen.length, new Set(seen).size]).toEqual([6, 6]);
      // A cursor of an action the caller cannot read is an unknown cursor.
      await expect(ledgerEntries(e, owner({ principal: "pat:x", owner: false }), { since: day(), limit: 2, before: seen[0] as string })).rejects.toThrow("before");
    } finally {
      await db.close();
    }
  });

  it("a merchant budget counts that merchant only; a settle happens once, in the held currency, and says when it passed the hold", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await addRule(e, { verb: "spend", decision: "allow", merchant: "Acme", recipient: null, currency: "USD", max_amount: null, budget_window: "month", budget_amount: 10, enforce: true, member_id: null, approval: "none" }, "test");
      const a = owner({ principal: "pat:m" });
      await logAction(e, a, { verb: "spend", summary: "elsewhere", counterparty: "Other", spent: 50, currency: "USD", estimated: true });
      const hold = await policyReserve(e, a, { verb: "spend", amount: { value: 8, currency: "USD" }, summary: "acme ink", merchant: "acme" });
      expect(hold.reserved?.amount).toBe(8);
      await expect(logAction(e, a, { verb: "spend", action_id: hold.reserved!.action_id, spent: 8, currency: "EUR", estimated: true })).rejects.toThrow("held in USD");
      await expect(logAction(e, a, { verb: "spend", action_id: hold.reserved!.action_id, spent: 8, currency: "USD", counterparty: "Other", estimated: true })).rejects.toThrow("held for acme");
      const settled = await logAction(e, a, { verb: "spend", action_id: hold.reserved!.action_id, spent: 9.5, currency: "USD", estimated: true });
      expect(settled.exceeded_hold_by).toBe(1.5);
      await expect(logAction(e, a, { verb: "spend", action_id: hold.reserved!.action_id, spent: 1, currency: "USD", estimated: true })).rejects.toThrow("already done");
    } finally {
      await db.close();
    }
  });

  it("a member reads only its own member's actions; the owner reads all", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(`INSERT INTO members (id) VALUES ('ann'), ('bob')`);
      await logAction(e, owner({ principal: "pat:ann", member: "ann", owner: false }), { verb: "send", summary: "sent the minutes" });
      await logAction(e, owner({ principal: "pat:bob", member: "bob", owner: false }), { verb: "book", summary: "booked a room" });
      const since = new Date(Date.now() - 3600_000);
      const ann = await ledgerEntries(e, owner({ principal: "pat:ann2", member: "ann", owner: false }), { since, limit: 50 });
      expect(ann.map((r) => r.summary)).toEqual(["sent the minutes"]);
      expect((await ledgerEntries(e, owner(), { since, limit: 50 })).length).toBe(2);
      const loose = await ledgerEntries(e, owner({ principal: "pat:x", owner: false }), { since, limit: 50 });
      expect(loose).toEqual([]);
      const card = await buildValueCard(e);
      expect(card.state).toBe("complete");
      const row = card.rows.find((r) => r.id === "agent_actions")!;
      expect(row.value?.done).toBe(2);
      expect(renderValueCard(card)).toContain("Outside actions agents recorded: 2");
    } finally {
      await db.close();
    }
  });

  it("the card counts conversations, links and the pages brought up and opened afterwards, and a figure that is switched off says how to switch it on", async () => {
    const db = await open();
    const e = db.storage.engine();
    const kept = { extract: process.env.MEMRAIN_LOOPS_EXTRACT, track: process.env.MEMRAIN_TRACK_RETRIEVAL };
    try {
      delete process.env.MEMRAIN_LOOPS_EXTRACT;
      delete process.env.MEMRAIN_TRACK_RETRIEVAL;
      await e.query(`INSERT INTO pages (slug, content_hash, type, title, created_at, deleted_at, last_retrieved_at) VALUES
        ('c/new', 'h', 'conversation', 'a', now(), NULL, NULL), ('c/old', 'h', 'conversation', 'b', now() - interval '90 days', NULL, NULL), ('c/gone', 'h', 'conversation', 'c', now(), now(), NULL),
        ('n/opened', 'h', 'note', 'd', now(), NULL, now()), ('n/left', 'h', 'note', 'e', now(), NULL, now() - interval '5 days')`);
      await e.query(`INSERT INTO links (source_slug, target_slug, type, written_at) VALUES ('c/new', 'n/opened', 'mentions', now()), ('c/old', 'n/left', 'mentions', now() - interval '90 days'), ('c/gone', 'n/left', 'mentions', now())`);
      // Brought up twice is one page; 40 days ago is outside the window.
      await e.query(`INSERT INTO context_volunteer_events (slug, volunteered_at) VALUES
        ('n/opened', now() - interval '2 days'), ('n/opened', now() - interval '1 day'), ('n/left', now() - interval '2 days'), ('c/old', now() - interval '40 days')`);
      const row = async (id: string) => (await buildValueCard(e)).rows.find((r) => r.id === id)!;
      expect((await row("conversations")).value).toEqual({ total: 2, new_in_window: 1 });
      expect((await row("links")).value).toEqual({ total: 2, new_in_window: 1 });
      expect((await row("brought_up")).value).toEqual({ pages: 2, opened: 1 });
      process.env.MEMRAIN_TRACK_RETRIEVAL = "0";
      expect((await row("brought_up")).value).toEqual({ pages: 2, opened: null });

      expect(await row("loops_closed")).toMatchObject({ status: "off", turn_on: "MEMRAIN_LOOPS_EXTRACT" });
      const card = await buildValueCard(e);
      expect(card.state).toBe("complete");
      expect(renderValueCard(card)).toContain("Open loops closed: off (memrain config set MEMRAIN_LOOPS_EXTRACT 1)");
      process.env.MEMRAIN_LOOPS_EXTRACT = "1";
      expect((await row("loops_closed")).status).toBe("measured");
    } finally {
      for (const [k, v] of [["MEMRAIN_LOOPS_EXTRACT", kept.extract], ["MEMRAIN_TRACK_RETRIEVAL", kept.track]] as const) v === undefined ? delete process.env[k] : process.env[k] = v;
      await db.close();
    }
  });

  it("the card counts only calls that were made, and says how many of them have no known cost", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(`INSERT INTO mcp_spend_log (operation, model, spend_cents, input_tokens, outcome, cost_incomplete) VALUES
        ('think', 'priced', 150, 10, 'ok', false),
        ('think', 'no-price', NULL, 10, 'ok', false),
        ('think', 'half', 20, 10, 'ok', true),
        ('think', 'priced', 0, NULL, 'refused', false),
        ('think', 'priced', 0, NULL, 'rejected', false)`);
      const card = await buildValueCard(e);
      expect(card.rows.find((r) => r.id === "model_spend")?.value).toEqual({ usd: 1.7, calls: 3, unknown_calls: 2 });
      expect(renderValueCard(card)).toContain("Paid model spend: $1.70 over 3 calls, 2 with no known cost");
    } finally {
      await db.close();
    }
  });
});
