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
  await addRule(storage.engine(), { verb: "send", decision: "allow", merchant: null, recipient: "self", currency: null, max_amount: null, budget_window: null, budget_amount: null, enforce: false, member_id: null }, "test");
  await addRule(storage.engine(), { verb: "spend", decision: "allow", merchant: null, recipient: null, currency: "USD", max_amount: 20, budget_window: null, budget_amount: null, enforce: false, member_id: "ann" }, "test");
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

  it("is off the public ingress", () => {
    for (const t of ["policy_check", "policy_reserve", "log_action", "ledger"]) expect(PUBLIC_GUARD_INTERNALS.FORBIDDEN_MCP_TOOLS_FROM_PUBLIC.has(t)).toBe(true);
  });
});
