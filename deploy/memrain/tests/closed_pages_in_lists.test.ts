/**
 * The page lists of a caller some pages are closed to: full, and counting only what it may see.
 *
 * Value: protects=find_orphans, get_recent_salience, find_anomalies, find_experts and find_contradictions fill their
 * limit with open rows however many closed ones rank first, and a link count never includes a neighbour closed to
 * the caller, nor does a link from one take a page off the unlinked list; fails_when=closed rows are dropped after the
 * LIMIT, or an edge counts without a test of both its ends.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { seedMember } from "./helpers/member-seed.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { PROVENANCE_COMPLETE_KEY } from "../src/core/member-isolation.ts";
import { setSourceOwnerOnly } from "../src/core/owner-only.ts";
import { addRule, setFolderRulesEnabled } from "../src/core/folder-rules.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { addLink } from "../src/core/links.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";

setDefaultTimeout(120000);

const WHO = { actor: "test", via: "cli" } as const;

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`page lists over closed pages ${engine.name}`, () => {
  let db: Awaited<ReturnType<typeof engine.open>>;
  const auth = (memberId: string): AuthInfo => ({
    token: `t-${memberId}`, clientId: `c-${memberId}`, memberId, scopes: ["read"], isPublic: false, sourceId: "default",
    allowedSources: memberId === "owner-r" ? ["default", "me-mail"] : ["default"],
  });
  const call = async (name: string, args: Record<string, unknown>, memberId?: string) => {
    const r = await dispatchTool(db.storage, { name, arguments: args }, memberId ? { authInfo: auth(memberId) } : {});
    expect(r.isError ?? false).toBe(false);
    return JSON.parse(r.content[0]!.text) as Record<string, Array<Record<string, unknown>>>;
  };
  const slugs = (rows: Array<Record<string, unknown>> | undefined) => (rows ?? []).map((r) => r["slug"] as string);
  const link = (source_slug: string, target_slug: string, type = "mentions") => addLink(db.storage, { source_slug, target_slug, type, source_id: "default" });

  beforeAll(async () => {
    db = await engine.open();
    const e = db.storage.engine();
    for (const m of ["bob-r", "owner-r"]) await seedMember(e, m, {}, WHO);
    await setOwner(e, "owner-r");
    await e.query(`INSERT INTO config (key, value) VALUES ($1, now()::text) ON CONFLICT (key) DO NOTHING`, [PROVENANCE_COMPLETE_KEY]);
    await registerSource(e, { id: "me-mail", kind: "mailbox", pathPrefix: "mail:me" });
    await setSourceOwnerOnly(e, "me-mail", true);
    // Three pages read out of the owner-only source and three out of a closed note rank before the three open ones.
    let n = 0;
    const page = async (slug: string, salience: number) => {
      await putPage(db.storage, { slug, type: "note", title: slug, markdown_body: `${slug} body`, source_id: "default" });
      await e.query(`INSERT INTO derived_origin_refs (row_kind, row_id, ref_kind, ref_id) VALUES ('page', $1, 'none', '') ON CONFLICT DO NOTHING`, [slug]);
      await e.query(`UPDATE pages SET salience = $2, updated_at = now() - interval '200 days' - $3 * interval '1 day' WHERE slug = $1`, [slug, salience, n++]);
    };
    await page("hr/pay-review", 0.1);
    for (const i of [1, 2, 3]) {
      await page(`notes/mail-${i}`, 0.9);
      await e.query(`INSERT INTO derived_origins (row_kind, row_id, origin_source_id) VALUES ('page', $1, 'me-mail')`, [`notes/mail-${i}`]);
      await page(`notes/pay-${i}`, 0.9);
      await e.query(`INSERT INTO derived_origin_refs (row_kind, row_id, ref_kind, ref_id) VALUES ('page', $1, 'ref', 'hr/pay-review')`, [`notes/pay-${i}`]);
    }
    for (const i of [1, 2, 3]) await page(`notes/open-${i}`, 0.6);
    // The anomaly list runs oldest first: one closed page leads that one too.
    await e.query(`UPDATE pages SET updated_at = now() - interval '400 days' WHERE slug = 'notes/mail-3'`);
    await addRule(e, { source: "default", prefix: "hr/", readers: ["member:owner-r"] }, WHO);
    await setFolderRulesEnabled(e, true, WHO, { MEMRAIN_INTERNAL_TOKEN: "closed-lists-internal" });
  });
  afterAll(async () => { await db.close(); });

  const OPEN = ["notes/open-1", "notes/open-2", "notes/open-3"];

  for (const [name, args, field] of [
    ["find_orphans", { limit: 3 }, "pages"],
    ["find_orphans", { limit: 3, strict: true }, "pages"],
    ["get_recent_salience", { limit: 3 }, "pages"],
    ["get_recent_salience", { limit: 3, recency_bias: "on" }, "pages"],
    ["find_anomalies", { limit: 3 }, "anomalies"],
    ["find_experts", { limit: 3 }, "experts"],
  ] as const) it(`${name} ${JSON.stringify(args)} fills its limit with open pages`, async () => {
    expect(slugs((await call(name, args, "bob-r"))[field]).sort()).toEqual(OPEN);
    // The operator's list still starts with the pages that rank first.
    expect(slugs((await call(name, args))[field])).toHaveLength(3);
    expect(slugs((await call(name, args, "owner-r"))[field])).not.toEqual(OPEN);
  });

  it("a page only a closed page links to is unlinked for whom that page is closed", async () => {
    const orphans = async (who: string | undefined, strict: boolean) =>
      slugs((await call("find_orphans", { limit: 50, strict }, who))["pages"]).filter((s) => s.startsWith("notes/open-"));
    // One closed by lineage, one by a folder rule, in both directions; and a link between two open pages.
    await link("notes/mail-1", "notes/open-1");
    await link("notes/open-2", "notes/pay-1");
    await link("hr/pay-review", "notes/open-3");
    for (const strict of [false, true]) expect((await orphans("bob-r", strict)).sort()).toEqual(OPEN);
    expect(await orphans(undefined, false)).toEqual(["notes/open-2"]);
    expect(await orphans(undefined, true)).toEqual([]);
    expect(await orphans("owner-r", true)).toEqual([]);
    await link("notes/open-2", "notes/open-3");
    expect((await orphans("bob-r", false)).sort()).toEqual(["notes/open-1", "notes/open-2"]);
    expect(await orphans("bob-r", true)).toEqual(["notes/open-1"]);
    await db.storage.engine().query("DELETE FROM links");
  });

  it("a closed neighbour is counted for nobody it is closed to, and closed pairs do not crowd out open ones", async () => {
    for (const i of [1, 2, 3]) { await link(`notes/mail-${i}`, "notes/open-1"); await link("notes/open-1", `notes/pay-${i}`); }
    await link("notes/open-2", "notes/open-1");
    const degree = async (who?: string) =>
      (await call("find_experts", { limit: 50 }, who))["experts"]!.find((r) => r["slug"] === "notes/open-1")!["degree"];
    expect(await degree("bob-r")).toBe(1);
    expect(await degree("owner-r")).toBe(7);
    expect(await degree()).toBe(7);
    const hub = async (who?: string) =>
      (await call("find_anomalies", { sigma: 0.5, limit: 50 }, who))["anomalies"]!.find((r) => r["slug"] === "notes/open-1" && r["kind"] === "degree_outlier")!["degree"];
    expect(await hub("bob-r")).toBe(1);
    expect(await hub()).toBe(7);

    await link("notes/open-2", "notes/open-3", "contradicts");
    for (const i of [1, 2, 3]) await link("notes/open-3", `notes/mail-${i}`, "contradicts");
    const pairs = (await call("find_contradictions", { limit: 1 }, "bob-r"))["contradictions"]!;
    expect(pairs.map((p) => p["target_slug"])).toEqual(["notes/open-3"]);
  });
});
