/**
 * MCP skills_manage with list_skills and get_skill: an agent-written skill is
 * served, labelled, only after check and enable, to its author's member only,
 * and never on the public ingress.
 * Value: protects=agent-written instructions reach other agents only through the checked path and never across
 * members or to the public bearer; fails_when=a draft is listed, the label is missing, another member or the public
 * ingress is served the skill; why_new=new tool and served-skill path; seam=dispatchTool over PGLite.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { manageSkill } from "../src/core/skills-store/store.ts";

let tmp: string;
let storage: Storage;

const ann: AuthInfo = { token: "t-ann", clientId: "ann-pat", memberId: "ann", scopes: ["read", "write"], sourceId: "default", allowedSources: ["default"], isPublic: false };
const bob: AuthInfo = { token: "t-bob", clientId: "bob-pat", memberId: "bob", scopes: ["read", "write"], sourceId: "default", allowedSources: ["default"], isPublic: false };

const BODY = `---
name: invoice-routine
description: |
  Check this month's invoices against the ledger.
triggers:
  - "run the invoice routine"
tools:
  - search
mutating: false
---

# Invoice routine

1. Call search for invoices from this month.
`;

async function call(name: string, args: Record<string, unknown>, opts: { authInfo?: AuthInfo; isPublic?: boolean } = {}) {
  const r = await dispatchTool(storage, { name, arguments: args }, opts);
  const text = r.content[0]!.text;
  let body: Record<string, any>;
  try { body = JSON.parse(text); } catch { body = { text }; }
  return { r, body };
}
const slugs = (b: Record<string, any>) => (b.skills as Array<{ slug: string }>).map((s) => s.slug);

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-mcp-skills-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  await storage.engine().query(`INSERT INTO members (id) VALUES ('ann'), ('bob')`);
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("MCP agent-written skills", () => {
  it("serves an enabled skill, labelled, to its author's member only", async () => {
    await call("skills_manage", { action: "draft", name: "invoice-routine", body: BODY }, { authInfo: ann });
    expect(slugs((await call("list_skills", {}, { authInfo: ann })).body)).not.toContain("invoice-routine");
    expect((await call("skills_manage", { action: "check", name: "invoice-routine" }, { authInfo: ann })).body.state).toBe("checked");
    // Over MCP the agent cannot put it live; the owner does on the brain host (memrain skills enable).
    expect((await call("skills_manage", { action: "enable", name: "invoice-routine" }, { authInfo: ann })).r.isError).toBe(true);
    await manageSkill(storage.engine(), { principal: "host-cli", member: null, owner: true, knownNames: async () => [] }, { action: "enable", name: "invoice-routine", humanApproved: true });

    const listed = (await call("list_skills", { query: "invoice" }, { authInfo: ann })).body;
    expect(slugs(listed)).toContain("invoice-routine");
    expect(listed.brain_skills_note).toContain("Written by an agent");
    const got = (await call("get_skill", { name: "invoice-routine" }, { authInfo: ann })).body.skill;
    expect(got.origin).toBe("brain");
    expect(got.body).toContain("Invoice routine");
    expect(got.usable_tools).toEqual(["search"]);

    expect(slugs((await call("list_skills", {}, { authInfo: bob })).body)).not.toContain("invoice-routine");
    expect((await call("get_skill", { name: "invoice-routine" }, { authInfo: bob })).r.isError).toBe(true);
    expect((await call("skills_manage", { action: "retire", name: "invoice-routine" }, { authInfo: bob })).r.isError).toBe(true);
  });

  it("a credential bound to no member is not the owner, also on a brain with no enabled members", async () => {
    const host = { principal: "host-cli", member: null, owner: true, knownNames: async () => [] };
    const body = BODY.replaceAll("invoice-routine", "owner-routine");
    await manageSkill(storage.engine(), host, { action: "draft", name: "owner-routine", body });
    await manageSkill(storage.engine(), host, { action: "check", name: "owner-routine" });
    await manageSkill(storage.engine(), host, { action: "enable", name: "owner-routine", humanApproved: true });
    const scoped: AuthInfo = { token: "t-scoped", clientId: "scoped-pat", scopes: ["read", "write"], sourceId: "default", allowedSources: ["default"], isPublic: false };
    await storage.engine().query(`UPDATE members SET status = 'disabled'`);
    try {
      expect(slugs((await call("list_skills", {}, { authInfo: scoped })).body)).not.toContain("owner-routine");
      expect((await call("get_skill", { name: "owner-routine" }, { authInfo: scoped })).r.isError).toBe(true);
      expect((await call("skills_manage", { action: "retire", name: "owner-routine" }, { authInfo: scoped })).r.isError).toBe(true);
    } finally {
      await storage.engine().query(`UPDATE members SET status = 'enabled'`);
    }
  });

  it("never serves brain skills on the public ingress", async () => {
    const pub = await call("list_skills", {}, { isPublic: true });
    expect(JSON.stringify(pub.body)).not.toContain("invoice-routine");
  });
});
