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
import { addRule, decide, readRules, retireRule, type PolicyRule } from "../src/core/actions/policy.ts";
import { confirmAction, ledgerEntries, ledgerTotals, logAction, policyReserve, type LedgerCaller } from "../src/core/actions/ledger.ts";
import { buildValueCard, renderValueCard } from "../src/core/actions/value-card.ts";

setDefaultTimeout(60_000);

const rule = (over: Partial<PolicyRule>): PolicyRule => ({
  id: 1, verb: "spend", decision: "allow", merchant: null, recipient: null, currency: null, max_amount: null,
  budget_window: null, budget_amount: null, enforce: false, member_id: null, note: null, ...over,
});

describe("policy decision table", () => {
  it("no rule: none, ask first", () => {
    const a = decide([], { verb: "send" });
    expect(a.decision).toBe("none");
    expect(a.requires_approval).toBe(true);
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

  it("a hold whose merchant is missing is not recorded as approved by policy when a merchant rule could deny it", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      const general = { verb: "spend", decision: "allow", merchant: null, recipient: null, currency: null, max_amount: null, budget_window: null, budget_amount: null, enforce: false, member_id: null } as const;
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
      const allow = await addRule(e, { verb: "spend", decision: "allow", merchant: null, recipient: null, currency: "USD", max_amount: 100, budget_window: null, budget_amount: null, enforce: false, member_id: null }, "test");
      const budget = await addRule(e, { verb: "spend", decision: "allow", merchant: null, recipient: null, currency: "USD", max_amount: null, budget_window: "month", budget_amount: 30, enforce: true, member_id: null }, "test");
      expect((await readRules(e, null)).map((r) => r.id)).toEqual([allow, budget]);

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
      expect(await confirmAction(e, cancel.action_id as string)).toBe(true);

      const t = await ledgerTotals(e, owner(), new Date(Date.now() - 86_400_000));
      expect(t.actions).toBe(2);
      expect(t.by_verb).toEqual({ spend: 1, cancel: 1 });
      expect(t.minutes_saved).toEqual({ confirmed: 5, estimated: 10 });
      expect(t.money).toEqual([{ currency: "USD", spent: { evidenced: 12.5 }, saved: { monthly: { confirmed: 9.99 } } }]);
      expect(t.holds).toEqual([{ currency: "USD", amount: 10, count: 2 }]);

      // After settling, 12.50 spent + 10 held of 30: 7.50 left, so 8 is refused (enforced).
      await expect(policyReserve(e, a, { verb: "spend", amount: { value: 8, currency: "USD" }, summary: "more" })).rejects.toThrow("budget");
      expect(await retireRule(e, budget)).toBe(true);
      expect((await policyReserve(e, a, { verb: "spend", amount: { value: 8, currency: "USD" }, summary: "more" })).reserved?.amount).toBe(8);
    } finally {
      await db.close();
    }
  });

  it("a merchant budget counts that merchant only; a settle happens once, in the held currency, and says when it passed the hold", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await addRule(e, { verb: "spend", decision: "allow", merchant: "Acme", recipient: null, currency: "USD", max_amount: null, budget_window: "month", budget_amount: 10, enforce: true, member_id: null }, "test");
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
