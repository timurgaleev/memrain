/**
 * `refuse_lowering: true` on page_put / page_edit / page_append: a write whose
 * writer tier is below the page's stored trust tier is refused, and nothing is
 * written, instead of silently lowering an owner-confirmed page.
 *
 * Value: protects=an opted-in agent write never lowers a confirmed page; fails_when=the flag is ignored or
 * checked outside the write transaction; why_new=no test covered page tier lowering by writes; seam=none
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { dispatchTool, type ToolCallResult } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { registerSource } from "../src/core/sources.ts";

const SOURCE = "lower-a";
const agent: AuthInfo = { token: "tok-lower", clientId: "client-lower", scopes: ["read", "write"], sourceId: SOURCE, allowedSources: [SOURCE], isPublic: false };

let tmp: string;
let storage: Storage;
const call = (name: string, args: Record<string, unknown>, authInfo?: AuthInfo): Promise<ToolCallResult> =>
  dispatchTool(storage, { name, arguments: args }, authInfo ? { authInfo } : {});
const body = (r: ToolCallResult): any => JSON.parse(r.content[0]!.text);
const page = async (slug: string) => (await storage.engine().query<{ markdown_body: string; trust_tier: string | null }>(
  "SELECT markdown_body, trust_tier FROM pages WHERE slug = $1", [slug])).rows[0]!;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-refuse-lowering-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  await registerSource(storage.engine(), { id: SOURCE, kind: "vault", pathPrefix: "/lower-a" });
  for (const slug of ["notes/confirmed", "notes/lowered"]) {
    const r = await call("page_put", { slug, markdown_body: "Owner wrote this." });
    expect(r.isError).toBeFalsy();
  }
  // Recorded owner tier, as an owner write on this install leaves it.
  await storage.engine().query("UPDATE pages SET trust_tier = 'owner', source_id = $1 WHERE slug LIKE 'notes/%'", [SOURCE]);
});
afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("refuse_lowering", () => {
  it("refuses an agent page_put, page_edit and page_append that would lower an owner page", async () => {
    const attempts: [string, Record<string, unknown>][] = [
      ["page_put", { slug: "notes/confirmed", markdown_body: "Agent rewrite.", refuse_lowering: true }],
      ["page_edit", { slug: "notes/confirmed", expected_version: 1, edits: [{ old_text: "Owner wrote this.", new_text: "Agent edit." }], refuse_lowering: true }],
      ["page_append", { slug: "notes/confirmed", content: "Agent addition.", refuse_lowering: true }],
    ];
    for (const [tool, args] of attempts) {
      const r = await call(tool, args, agent);
      expect(r.isError).toBe(true);
      expect(body(r).error).toBe("trust_lowering_refused");
    }
    expect(await page("notes/confirmed")).toEqual({ markdown_body: "Owner wrote this.", trust_tier: "owner" });
  });

  it("without the flag the write goes through and lowers the tier as before", async () => {
    const r = await call("page_put", { slug: "notes/lowered", markdown_body: "Agent rewrite." }, agent);
    expect(r.isError).toBeFalsy();
    expect((await page("notes/lowered")).trust_tier).toBe("agent");
    // The page is now agent tier: the same agent may keep writing it with the flag on.
    const again = await call("page_append", { slug: "notes/lowered", content: "More.", refuse_lowering: true }, agent);
    expect(again.isError).toBeFalsy();
  });
});
