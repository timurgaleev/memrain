/**
 * Profile facets (add_fact facet, context_pack {profile}), check_claims, and
 * whoami {explain}.
 * Value: protects=a profile fact lands only on the caller's own profile and is read back at the caller's scope;
 * a number in a draft is judged against readable, owner-written allowed claims only; whoami explains a refusal
 * with the same predicate a call meets; fails_when=a facet writes onto another entity, the reserved metric is
 * writable by hand, a remote reader sees a private profile fact, an agent-written page approves a number,
 * $2,100,000 fails to match $2.1M, or explain disagrees with tools/call; why_new=new params and tool;
 * seam=dispatchTool over PGLite.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { putPage } from "../src/core/pages.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { checkClaim, extractClaims } from "../src/core/claims/check.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";

let tmp: string;
let storage: Storage;

const client = (extra: Partial<AuthInfo> = {}): AuthInfo =>
  ({ token: "t", clientId: "agent-1", scopes: ["read", "write"], sourceId: "default", allowedSources: ["default"], isPublic: false, ...extra });

async function call(name: string, args: Record<string, unknown>, authInfo?: AuthInfo) {
  const r = await dispatchTool(storage, { name, arguments: args }, authInfo ? { authInfo } : {});
  return { r, body: JSON.parse(r.content[0]!.text) as Record<string, any> };
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-mcp-profile-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("profile facets", () => {
  it("saves a facet on the owner's profile and refuses the reserved metric, unknown facets and other entities", async () => {
    const saved = await call("add_fact", { fact: "Vegetarian", facet: "diet", visibility: "world" });
    expect(saved.r.isError).toBeFalsy();
    const row = (await storage.engine().query<{ entity_slug: string; claim_metric: string; kind: string }>(
      `SELECT entity_slug, claim_metric, kind FROM entity_facts WHERE fact = 'Vegetarian'`)).rows[0]!;
    expect(row).toEqual({ entity_slug: "memory/owner", claim_metric: "profile_diet", kind: "preference" });
    await call("add_fact", { fact: "Shoe size EU 43", facet: "size.shoe", visibility: "world" });
    await call("add_fact", { fact: "Allergic to peanuts", facet: "allergy" });

    expect((await call("add_fact", { entity_slug: "people/x", fact: "x", claim_metric: "profile.diet" })).body.error).toBe("invalid_params");
    expect((await call("add_fact", { fact: "x", facet: "mood" })).body.error).toBe("invalid_params");
    expect((await call("add_fact", { fact: "x", facet: "diet", entity_slug: "people/someone-else" })).body.error).toBe("invalid_params");
  });

  it("context_pack {profile} returns facets, constraints and preferences; a remote reader sees world rows only", async () => {
    const own = (await call("context_pack", { profile: true })).body.profile;
    expect(own.entity).toEqual({ slug: "memory/owner", basis: "reserved_page" });
    expect(own.facets.map((f: any) => f.facet).sort()).toEqual(["diet", "size.shoe"]);
    expect(own.constraints.map((f: any) => f.claim)).toEqual(["Allergic to peanuts"]);

    // On a brain with no enabled members, a credential speaks for the owner, but reads world facts only.
    const remote = (await call("context_pack", { profile: true }, client())).body.profile;
    expect(remote.facets.length).toBe(2);
    expect(remote.constraints).toEqual([]);
  });

  it("context_pack {profile} keeps a credential's trust floor: an agent-written profile fact stays out", async () => {
    // Value: protects=a credential with a trust floor never reads agent-written profile facts; fails_when=the profile
    // block reads entity_facts past min_trust; why_new=the pack's other parts were floored, the profile block was not; seam=none
    expect((await call("add_fact", { fact: "Prefers aisle seats", facet: "style", visibility: "world" }, client())).r.isError).toBeFalsy();
    const open = (await call("context_pack", { profile: true }, client())).body.profile;
    expect(open.facets.map((f: any) => f.claim)).toContain("Prefers aisle seats");
    const floored = (await call("context_pack", { profile: true }, client({ minTrust: "owner" }))).body.profile;
    expect(floored.facets.map((f: any) => f.claim)).not.toContain("Prefers aisle seats");
    expect(floored.facets.map((f: any) => f.facet).sort()).toEqual(["diet", "size.shoe"]);
    await storage.engine().query(`DELETE FROM entity_facts WHERE fact = 'Prefers aisle seats'`);
  });

  it("a slug-bound client cannot save a facet outside its prefixes", async () => {
    const bound = client({ clientId: "bound-1", boundSlugPrefixes: ["projects/"] });
    const r = await call("add_fact", { fact: "Prefers tea", facet: "diet" }, bound);
    expect(r.body.error).toBe("permission_denied");
  });

  it("a credential that is neither the owner nor a member with a page has no profile once the brain has members", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO members (id) VALUES ('m1') ON CONFLICT DO NOTHING`);
    try {
      expect((await call("add_fact", { fact: "Likes jazz", facet: "style" }, client())).body.error).toBe("invalid_params");
      expect((await call("context_pack", { profile: true }, client())).body.profile.entity).toBeNull();
      // A member never inherits the owner's configured entity.
      const prior = process.env["MEMRAIN_OWNER_ENTITY"];
      process.env["MEMRAIN_OWNER_ENTITY"] = "people/owner-example";
      try {
        expect((await call("add_fact", { fact: "Likes jazz", facet: "style" }, client({ clientId: "m1-pat", memberId: "m1" }))).body.error).toBe("invalid_params");
        expect((await call("context_pack", { profile: true })).body.profile.entity.slug).toBe("people/owner-example");
      } finally {
        if (prior === undefined) delete process.env["MEMRAIN_OWNER_ENTITY"];
        else process.env["MEMRAIN_OWNER_ENTITY"] = prior;
      }
    } finally {
      await e.query(`DELETE FROM members WHERE id = 'm1'`);
    }
  });

  it("the trust floor is applied before the row cap: many newer agent rows never hide the owner's", async () => {
    await storage.engine().query(`INSERT INTO entity_facts (entity_slug, source_id, fact, kind, visibility, written_by, written_by_principal, trust_tier, written_at)
      SELECT 'memory/owner', 'default', 'Agent guess ' || n, 'preference', 'world', 'client:agent-1', 'client:agent-1', 'agent', now() + interval '1 minute' FROM generate_series(1, 205) n`);
    const floored = (await call("context_pack", { profile: true }, client({ minTrust: "owner" }))).body.profile;
    expect(floored.facets.map((f: any) => f.facet).sort()).toEqual(["diet", "size.shoe"]);
    expect(floored.preferences).toEqual([]);
    expect(floored.truncated).toBe(false);
  });
});

describe("check_claims", () => {
  it("compares the newest lines and the first claims of an oversized call, and says what it left out", async () => {
    await putPage(storage, {
      slug: "claims/huge", type: "note", compiled_truth: { claims: "allowed" }, written_by: "test",
      markdown_body: `${"- 2020-01-01: 40 llamas.\n".repeat(2500)}- 2030-01-01: 41 llamas.`,
    });
    const { body } = await call("check_claims", { text: `We have 41 llamas. ${"We have 40 llamas. ".repeat(600)}` });
    expect(body.lines_truncated).toBe(true);
    expect(body.claims).toHaveLength(500);
    expect(body.claims_unchecked).toBe(101);
    expect(body.note).toContain("101 claim(s) were not checked");
    expect(body.claims[0]).toMatchObject({ status: "supported", cited: { date: "2030-01-01" } });
    expect(body.claims[1]).toMatchObject({ status: "conflicts" });
    await storage.engine().query(`UPDATE pages SET deleted_at = NOW() WHERE slug = 'claims/huge'`);
  });

  it("matches $2,100,000 to $2.1M, reports conflicts and not_found, and skips agent-written pages", async () => {
    await putPage(storage, {
      slug: "company/facts", type: "note", title: "Company facts", compiled_truth: { claims: "allowed" }, written_by: "test",
      markdown_body: "- 2026-01-01: ARR is $1.8M. Source: billing.\n- 2026-03-01: ARR is $2.1M. Source: billing.\n- 2026-03-01: 20 paying customers.",
    });
    await putPage(storage, {
      slug: "company/agent-facts", type: "note", title: "Agent facts", compiled_truth: { claims: "allowed" }, written_by: "agent", trust_tier: "agent",
      markdown_body: "- 2026-04-01: 99 employees.",
    });
    const { r, body } = await call("check_claims", { text: "Our ARR is $2,100,000. We have 25 paying customers. We employ 99 people." });
    expect(r.isError).toBeFalsy();
    const by = (s: string) => body.claims.find((c: any) => c.claim.includes(s));
    expect(by("ARR").status).toBe("supported");
    expect(by("ARR").cited.line).toBe(2);
    expect(by("paying").status).toBe("conflicts");
    expect(by("employ").status).toBe("not_found");
    expect(body.skipped).toEqual([{ slug: "company/agent-facts", source_id: "default", reason: "written_by_agent" }]);
    expect((await call("check_claims", { text: "" })).body.error).toBe("invalid_params");
  });

  it("skips an allowed-claims page an agent wrote, with no trust tier passed by the writer", async () => {
    // Value: protects=an agent cannot approve its own numbers through a page it wrote; fails_when=an agent's page_put
    // leaves the page read as trusted; why_new=the other test passes trust_tier explicitly; seam=none
    await putPage(storage, {
      slug: "company/agent-wrote", type: "note", compiled_truth: { claims: "allowed" }, written_by: "mcp", written_by_principal: "agent-1",
      markdown_body: "- 2026-05-01: 77 regional offices.",
    });
    try {
      const { body } = await call("check_claims", { text: "We have 77 regional offices." });
      expect(body.claims[0].status).toBe("not_found");
      expect(body.skipped).toContainEqual({ slug: "company/agent-wrote", source_id: "default", reason: "written_by_agent" });
    } finally {
      await storage.engine().query(`DELETE FROM pages WHERE slug = 'company/agent-wrote'`);
    }
  });

  it("reads only the caller's sources: a line in another source never supports a claim", async () => {
    const { registerSource } = await import("../src/core/sources.ts");
    await registerSource(storage.engine(), { id: "work", kind: "vault", pathPrefix: "work/" });
    await putPage(storage, { slug: "work-facts", type: "note", compiled_truth: { claims: "allowed" }, written_by: "test", source_id: "work", markdown_body: "- 2026-05-01: 7 offices worldwide." });
    expect((await call("check_claims", { text: "We have 7 offices worldwide." })).body.claims[0].status).toBe("supported");
    expect((await call("check_claims", { text: "We have 7 offices worldwide." }, client())).body.claims[0].status).toBe("not_found");
  });

  it("checks every number in a sentence, so one contradicted number is never read as supported", () => {
    const lines = [{ slug: "a", source_id: "default", line: 1, date: "2026-01-01", text: "- 2026-01-01: 12 paying customers and 3 engineers." }];
    expect(extractClaims("We have 12 paying customers and 5 engineers.")).toHaveLength(1);
    expect(checkClaim("We have 12 paying customers and 5 engineers.", lines).status).toBe("conflicts");
    expect(checkClaim("Revenue grew 12%.", lines).status).toBe("not_found");
    const money = [{ slug: "a", source_id: "default", line: 1, date: "2026-01-01", text: "- 2026-01-01: Profit is $5M." }];
    expect(checkClaim("Profit is $5M.", money).status).toBe("supported");
    expect(checkClaim("Profit is -$5M.", money).status).not.toBe("supported");
    expect(checkClaim("Profit is €5M.", money).status).not.toBe("supported");
    expect(checkClaim("Profit grew 20%.", [{ slug: "a", source_id: "default", line: 1, date: "2026-01-01", text: "- 2026-01-01: Profit grew 10-20%." }]).status).toBe("supported");
  });
});

describe("whoami {explain}", () => {
  it("explains refusals with the same predicate a call meets, and names an unloaded pack", async () => {
    const reader = client({ scopes: ["read"] });
    const { body } = await call("whoami", { explain: ["page_put", "run_doctor", "learned", "check_claims", "pagee_get"] }, reader);
    const by = new Map((body.explain as Array<Record<string, any>>).map((x) => [x.tool, x]));
    expect(by.get("page_put")).toMatchObject({ callable: false });
    expect(by.get("page_put")!.reason).toContain("write");
    expect(by.get("run_doctor")).toMatchObject({ callable: false, reason: expect.stringContaining("operator-only") });
    expect(by.get("learned")).toMatchObject({ callable: false });
    expect(by.get("check_claims")).toMatchObject({ callable: true, pack: "review" });
    expect(by.get("pagee_get")).toMatchObject({ callable: false, fix: "Did you mean page_get?" });
    // A refusal explain reports is the one a call meets.
    expect((await call("page_put", { slug: "notes/x", content: "x" }, reader)).r.isError).toBe(true);
    expect((await call("whoami", { explain: Array.from({ length: 21 }, (_, i) => `t${i}`) })).body.error).toBe("invalid_params");
  });
});
