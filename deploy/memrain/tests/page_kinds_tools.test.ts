/** The agent tools over the kinds of pages: who may change them, and that a reader learns nothing from pages closed to them. */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { addRule, setFolderRulesEnabled } from "../src/core/folder-rules.ts";
import { PROVENANCE_COMPLETE_KEY } from "../src/core/member-isolation.ts";
import { putPage } from "../src/core/pages.ts";
import type { Storage } from "../src/core/storage.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { ownerRefusal } from "../src/mcp/visibility.ts";
import { seedMember } from "./helpers/member-seed.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

const SRC = "team-wiki";
const who = { actor: "test", via: "cli" } as const;
let storage: Storage;
let engine: Engine;
let close: () => Promise<void>;

const cred = (memberId: string): AuthInfo =>
  ({ token: `t-${memberId}`, clientId: `c-${memberId}`, scopes: ["read", "write", "admin"], sourceId: SRC, allowedSources: [SRC], isPublic: false, memberId });
const bob = cred("bob");
const own = cred("own");
const call = async (name: string, args: Record<string, unknown> = {}, authInfo?: AuthInfo): Promise<any> =>
  JSON.parse((await dispatchTool(storage, { name, arguments: args }, authInfo ? { authInfo } : {})).content[0]!.text);
const put = (slug: string, more: Record<string, unknown> = {}) => putPage(storage, { slug, title: slug.split("/").at(-1)!, markdown_body: "Some text.", source_id: SRC, written_by: "c-hr", written_by_principal: "client:c-hr", ...more });

beforeAll(async () => {
  ({ storage, close } = await storageEngines(process.env["MEMRAIN_TEST_POSTGRES_URL"]).at(-1)!.open());
  engine = storage.engine();
  await engine.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ($1, 'other', '/tw')`, [SRC]);
  for (const m of ["bob", "hr", "own"]) await seedMember(engine, m, {}, who);
  await setOwner(engine, "own");
  await engine.query(`INSERT INTO config (key, value) VALUES ($1, now()::text) ON CONFLICT (key) DO NOTHING`, [PROVENANCE_COMPLETE_KEY]);
  await addRule(engine, { source: SRC, prefix: "hr/", readers: ["member:hr"] }, who);
  await setFolderRulesEnabled(engine, true, who, { MEMRAIN_INTERNAL_TOKEN: "x" });
  await put("hr/layoffs/plan-zeta");
  await put("hr/layoffs/odd", { type: "secretword", allowAdHocType: true });
  await put("open/odd", { type: "peson", allowAdHocType: true });
  await put("open/talk", { type: "conversation", allowAdHocType: true });
  await put("open/a");
});
afterAll(() => close());

describe("changing the kinds", () => {
  it("is the owner's alone, shown first and then done", async () => {
    const changes = [{ op: "add", one: "Contract", folders: ["hr/layoffs", "contracts"] }];
    expect((await call("page_kinds_change", { changes }, bob)).error).toBe("permission_denied");
    expect(ownerRefusal("page_kinds_change", { owner: false, folderRules: false })).toEqual({ kind: "owner_only" });
    const shown = await call("page_kinds_change", { changes }, own);
    expect(shown).toMatchObject({ ok: true, dry_run: true, changes: [{ op: "add", kind: { name: "contract", many: "Contracts" } }] });
    expect((await call("page_kinds")).kinds.map((k: { name: string }) => k.name)).not.toContain("contract");
    expect((await call("page_kinds_change", { changes, plan_hash: "0" }, own)).error).toBe("version_conflict");
    expect(await call("page_kinds_change", { changes, plan_hash: shown.plan_hash }, own)).toMatchObject({ ok: true, dry_run: false });
    await put("contracts/frame");
    await put("hr/layoffs/plan-omega");
  });
});

// Value: protects=a closed note stays unknown; fails_when=saving a trait says that another value stands beside it; why_new=the
// answer names a disagreement in more cases now; seam=none
it("tells only the owner that a saved trait disagrees with another one", async () => {
  const say = (value: string, source: string, by: AuthInfo) => call("ontology_propose", { entity: "people/ada", dimension: "role", value, source, valid_from: "2025-01-01" }, by);
  await say("adviser", "hr/layoffs/plan-zeta", own);
  expect(await say("founder", "open/a", bob)).not.toHaveProperty("conflict");
  expect(await say("investor", "open/talk", own)).toHaveProperty("conflict", true);
});

describe("reading the kinds", () => {
  // Value: protects=a closed folder stays unknown; fails_when=counts, words, titles or folder names are read past the
  // reader's own page list; why_new=first read that lists every type and folder of the brain; seam=none
  it("counts and names only what the reader may open, and keeps folders to the owner", async () => {
    const seen = await call("page_kinds", {}, bob);
    const explained = await call("page_kind_explain", { kind: "contract" }, bob);
    expect(seen.kinds.find((k: { name: string }) => k.name === "contract")).toMatchObject({ pages: 1, one: "Contract" });
    expect(seen.not_a_kind).toEqual([{ type: "peson", pages: 1 }]);
    expect(seen.could_be_kinds).toBeUndefined();
    expect(explained).toMatchObject({ pages: 1, newest: [{ slug: "contracts/frame" }] });
    expect(JSON.stringify([seen, explained])).not.toMatch(/layoff|secretword|zeta|omega|folders"/);
  });

  it("does not list the types of closed pages when a search names a type nobody has", async () => {
    for (const name of ["search", "query"]) {
      const seen = JSON.stringify(await call(name, { q: "text", types: ["nosuchtype"] }, bob));
      expect([name, seen.includes("nosuchtype"), seen.includes("secretword")]).toEqual([name, true, false]);
      // A kind without pages is no unknown word.
      expect([name, (await call(name, { q: "text", types: ["person"] }, bob)).notice]).toEqual([name, undefined]);
    }
  });

  it("gives the brain host every page, the folders and what could be a kind", async () => {
    const seen = await call("page_kinds");
    expect(seen.kinds.find((k: { name: string }) => k.name === "contract")).toMatchObject({ pages: 2, folders: ["hr/layoffs", "contracts"] });
    expect(seen.not_a_kind.map((t: { type: string }) => t.type).sort()).toEqual(["peson", "secretword"]);
    expect(seen.could_be_kinds.map((k: { kind: { name: string } }) => k.kind.name)).toEqual(["customer", "supplier", "competitor"]);
  });

  it("explains a kind by any of its words, and lists the kinds for a word that is none", async () => {
    expect((await call("page_kind_explain", { kind: "person" })).means).toHaveLength(3);
    const none = await call("page_kind_explain", { kind: "peson" });
    expect([none.error, none.suggestion]).toEqual(["not_found", expect.stringContaining("contract")]);
  });
});
