/**
 * MCP policy_check, policy_reserve, log_action and ledger over dispatch: the
 * owner's rules reach agents, holds and records land under the caller's write
 * source and principal, a member reads its own actions only, and the public
 * bearer reaches none of them.
 * Value: protects=agents see the owner's decision before acting and the ledger never shows one member another's
 * actions; fails_when=a rule is ignored, a credential without a write source records, a member reads another's
 * action by id, or the public ingress reaches the tools; why_new=new tools; seam=dispatchTool over PGLite.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { addRule } from "../src/core/actions/policy.ts";
import { putPage } from "../src/core/pages.ts";
import { PUBLIC_GUARD_INTERNALS } from "../src/http/public_guard.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";

let tmp: string;
let storage: Storage;

const ann: AuthInfo = { token: "t-ann", clientId: "ann-pat", memberId: "ann", scopes: ["read", "write"], sourceId: "default", allowedSources: ["default"], isPublic: false };
const bob: AuthInfo = { token: "t-bob", clientId: "bob-pat", memberId: "bob", scopes: ["read", "write"], sourceId: "default", allowedSources: ["default"], isPublic: false };

async function call(name: string, args: Record<string, unknown>, authInfo?: AuthInfo) {
  const r = await dispatchTool(storage, { name, arguments: args }, authInfo ? { authInfo } : {});
  const text = r.content[0]!.text;
  let body: Record<string, any>;
  try { body = JSON.parse(text); } catch { body = { text }; }
  return { r, body };
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-mcp-actions-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  await storage.engine().query(`INSERT INTO members (id) VALUES ('ann'), ('bob')`);
  await addRule(storage.engine(), { verb: "send", decision: "allow", merchant: null, recipient: "self", currency: null, max_amount: null, budget_window: null, budget_amount: null, enforce: false, member_id: null, approval: "none" }, "test");
  await addRule(storage.engine(), { verb: "spend", decision: "allow", merchant: null, recipient: null, currency: "USD", max_amount: 20, budget_window: null, budget_amount: null, enforce: false, member_id: "ann", approval: "none" }, "test");
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("MCP agent actions", () => {
  it("answers from the owner's rules, member rules only for that member", async () => {
    expect((await call("policy_check", { verb: "send", to: "self" }, ann)).body.decision).toBe("allow");
    expect((await call("policy_check", { verb: "send", to: "new" }, ann)).body.decision).toBe("none");
    expect((await call("policy_check", { verb: "spend", amount: 10, currency: "USD" }, ann)).body.decision).toBe("allow");
    expect((await call("policy_check", { verb: "spend", amount: 10, currency: "USD" }, bob)).body.decision).toBe("none");
    expect((await call("policy_check", {}, bob)).body.rules.map((r: any) => r.verb)).toEqual(["send"]);
    expect((await call("policy_check", { verb: "fly" }, ann)).r.isError).toBe(true);
  });

  it("holds, settles and reads back by request id; a member never reads another's action", async () => {
    const hold = await call("policy_reserve", { verb: "spend", amount: 15, currency: "USD", summary: "printer ink", request_id: "req-ann-0001" }, ann);
    expect(hold.body.reserved.amount).toBe(15);
    const id = hold.body.reserved.action_id as string;
    const done = await call("log_action", { verb: "spend", action_id: id, spent: 14.2, currency: "USD", estimated: true }, ann);
    expect(done.body.claim_basis).toBe("estimated");
    expect((await call("ledger", { request_id: "req-ann-0001" }, ann)).body.entries[0].spent).toBe(14.2);
    expect((await call("ledger", { action_id: id }, bob)).r.isError).toBe(true);
    expect((await call("log_action", { verb: "spend", action_id: id, spent: 1, currency: "USD", estimated: true }, bob)).r.isError).toBe(true);
    expect((await call("ledger", {}, ann)).body.actions).toBe(1);
    expect((await call("ledger", {}, bob)).body.actions).toBe(0);
  });

  it("calls a quarantined page unreadable evidence, so the flag tells nothing about it", async () => {
    for (const slug of ["receipts/open", "receipts/held"]) {
      await putPage(storage, { slug, type: "note", title: slug, markdown_body: "Receipt.", source_id: "default" });
    }
    await storage.engine().query(
      `INSERT INTO documents (id, source_path, title, frontmatter) VALUES ('held-mirror', 'page://receipts/held', 't', '{"quarantine": {"reason": "test"}}'::jsonb)`,
    );
    const r = await call("log_action", { verb: "send", summary: "sent the receipt", minutes_saved: 5, evidence: ["receipts/open", "receipts/held"] }, ann);
    expect(r.body.evidence).toEqual([{ ref: "receipts/open", readable: true }, { ref: "receipts/held", readable: false }]);
  });

  it("tells how much of a budget is used and left before anything is held", async () => {
    const e = storage.engine();
    const { id } = await addRule(e, { verb: "book", decision: "allow", merchant: null, recipient: null, currency: "EUR", max_amount: null, budget_window: "month", budget_amount: 100, enforce: false, member_id: "ann", approval: "none" }, "test");
    await call("log_action", { verb: "book", summary: "a room", spent: 60, currency: "EUR", estimated: true }, ann);
    await call("policy_reserve", { verb: "book", amount: 10, currency: "EUR", summary: "a table" }, ann);
    const check = async (amount?: number) => (await call("policy_check", { verb: "book", ...(amount === undefined ? {} : { amount, currency: "EUR" }) }, ann)).body;
    expect((await check()).budgets).toEqual([{ rule_id: id, window: "month", amount: 100, currency: "EUR", enforce: false, used: 60, held: 10, left: 30 }]);
    expect([(await check(30)).decision, (await check(31)).decision, (await check(31)).requires_approval]).toEqual(["allow", "ask", true]);
    await e.query("UPDATE agent_policy_rules SET retired_at = now() WHERE id = $1", [id]);
  });

  it("knows an action that disputes, returns, uses or reminds", async () => {
    for (const verb of ["dispute", "return", "use", "remind"]) expect((await call("policy_check", { verb }, ann)).body.verb).toBe(verb);
  });

  it("has no way for an agent to write or loosen a rule", async () => {
    const before = (await storage.engine().query("SELECT * FROM agent_policy_rules ORDER BY id")).rows;
    for (const args of [{ verb: "spend", decision: "allow", approval: "none" }, { action: "add", verb: "spend", decision: "allow" }, { action: "retire", id: 1 }]) await call("policy_check", args, bob);
    await call("policy_reserve", { verb: "spend", amount: 500, currency: "USD", summary: "big", approval: "none", approved_by_owner: true }, ann);
    await call("log_action", { verb: "spend", summary: "big", approved_by_owner: true, approval_by: "owner" }, ann);
    expect((await storage.engine().query("SELECT * FROM agent_policy_rules ORDER BY id")).rows).toEqual(before);
    expect((await storage.engine().query<{ n: number }>("SELECT count(*)::int AS n FROM agent_actions WHERE approval_by = 'owner'")).rows[0]!.n).toBe(0);
  });

  it("refuses a request id the store cannot keep, before anything is held", async () => {
    for (const request_id of ["short", "x".repeat(101)]) {
      const r = await call("policy_reserve", { verb: "spend", amount: 1, currency: "USD", summary: "ink", request_id }, ann);
      expect([r.r.isError, r.body.error]).toEqual([true, "invalid_params"]);
    }
  });

  it("gives an agent no way to confirm its own minutes", async () => {
    for (const claim of [{ minutes_confirmed: true }, { claim_basis: "confirmed" }]) {
      expect((await call("log_action", { verb: "send", summary: "mail", minutes_saved: 7, ...claim }, ann)).body.error).toBe("invalid_params");
    }
    const r = await call("log_action", { verb: "send", summary: "mail", minutes_saved: 7 }, ann);
    await call("ledger", { action_id: r.body.action_id, confirm: true, minutes: 7 }, ann);
    const row = (await storage.engine().query<{ claim_basis: string; minutes_confirmed: boolean }>("SELECT claim_basis, minutes_confirmed FROM agent_actions WHERE action_id = $1", [r.body.action_id])).rows[0];
    expect(row).toEqual({ claim_basis: "estimated", minutes_confirmed: false });
  });

  it("reads by counterparty and pages with before; a member never reaches another's actions through either", async () => {
    for (const n of [1, 2, 3]) await call("log_action", { verb: "book", summary: `table ${n}`, counterparty: "Bistro" }, ann);
    const first = (await call("ledger", { entries: true, counterparty: "bistro", limit: 2 }, ann)).body;
    expect([first.entries.map((x: any) => x.summary), typeof first.next_before]).toEqual([["table 3", "table 2"], "string"]);
    const second = (await call("ledger", { entries: true, counterparty: "bistro", limit: 2, before: first.next_before }, ann)).body;
    expect([second.entries.map((x: any) => x.summary), second.next_before]).toEqual([["table 1"], undefined]);
    expect((await call("ledger", { counterparty: "bistro" }, ann)).body.actions).toBe(3);
    expect((await call("ledger", { counterparty: "bistro" }, bob)).body.by_counterparty).toEqual([]);
    expect((await call("ledger", { entries: true, before: first.next_before }, bob)).r.isError).toBe(true);
  });

  it("is off the public ingress", () => {
    for (const t of ["policy_check", "policy_reserve", "log_action", "ledger"]) expect(PUBLIC_GUARD_INTERNALS.FORBIDDEN_MCP_TOOLS_FROM_PUBLIC.has(t)).toBe(true);
  });
});
