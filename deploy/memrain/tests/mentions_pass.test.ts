/**
 * The batch mentions pass: the preview counts the gazetteer mention links
 * every stored page would gain or lose against today's entity pages (a link
 * to an entity that is gone counted apart), hashes the plan and changes
 * nothing; the apply needs MEMRAIN_GAZETTEER=1 and the preview's hash, never
 * links across sources, never re-adds a target an explicit mention holds and
 * never removes an explicit mention.
 * Value: protects=the mention graph of pages saved before their entities existed;
 * fails_when=the preview writes, a stale plan applies, a cross-source link appears, or an explicit mention is touched;
 * why_new=the gazetteer only ran at write time; seam=none
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { applyMentionsPass, previewMentionsPass } from "../src/core/mentions-pass.ts";
import { buildGazetteer } from "../src/core/gazetteer.ts";

setDefaultTimeout(60_000);

let tmp: string;
let storage: Storage;
let prev: string | undefined;

beforeEach(async () => {
  prev = process.env.MEMRAIN_GAZETTEER;
  delete process.env.MEMRAIN_GAZETTEER;
  tmp = mkdtempSync(join(tmpdir(), "memrain-mentions-pass-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  await registerSource(storage.engine(), { id: "s2", kind: "vault", pathPrefix: "/s2" });
});

afterEach(async () => {
  if (prev === undefined) delete process.env.MEMRAIN_GAZETTEER;
  else process.env.MEMRAIN_GAZETTEER = prev;
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

const mentions = async (slug: string) => (await storage.engine().query<{ target_slug: string; link_kind: string | null }>(
  `SELECT target_slug, link_kind FROM links WHERE source_slug = $1 AND type = 'mentions' ORDER BY target_slug`, [slug],
)).rows;

describe("mentions pass", () => {
  it("previews, refuses without the switch or with a stale hash, applies, and keeps sources and explicit mentions apart", async () => {
    const e = storage.engine();
    await putPage(storage, { slug: "notes/sync", markdown_body: "Met Ana Lee and Acme Corp today." });
    await putPage(storage, { slug: "notes/old", markdown_body: "Nothing to see." });
    await putPage(storage, { slug: "notes/other", markdown_body: "Ana Lee was there.", source_id: "s2" });
    await putPage(storage, { slug: "people/ana-lee", type: "person", title: "Ana Lee", markdown_body: "Ana Lee." });
    await putPage(storage, { slug: "companies/acme-corp", type: "company", title: "Acme Corp", markdown_body: "A company." });
    // An explicit mention already holds Acme; a gazetteer link to an entity since deleted is stale.
    await e.query(`INSERT INTO links (source_slug, target_slug, type, link_source, source_id) VALUES ('notes/sync', 'companies/acme-corp', 'mentions', 'mentions', 'default')`);
    await e.query(`INSERT INTO links (source_slug, target_slug, type, link_kind, resolution_type, link_source, source_id) VALUES ('notes/old', 'people/gone-name', 'mentions', 'plain', 'qualified', 'mentions', 'default')`);

    const p = await previewMentionsPass(storage);
    expect(p).toMatchObject({ sources: 2, pages_changed: 2, links_to_add: 1, links_to_remove: 1, remove_stale_target: 1, stop_reason: "complete", gazetteer_enabled: false });
    expect(p.plan_hash).toMatch(/^[0-9a-f]{16}$/);
    expect(await mentions("notes/old")).toEqual([{ target_slug: "people/gone-name", link_kind: "plain" }]);

    await expect(applyMentionsPass(storage, p.plan_hash)).rejects.toMatchObject({ code: "gazetteer_off" });
    process.env.MEMRAIN_GAZETTEER = "1";
    await expect(applyMentionsPass(storage, "0000000000000000")).rejects.toMatchObject({ code: "plan_changed" });
    expect(await mentions("notes/old")).toHaveLength(1);

    const r = await applyMentionsPass(storage, p.plan_hash);
    expect(r.applied).toBe(2);
    expect(await mentions("notes/sync")).toEqual([{ target_slug: "companies/acme-corp", link_kind: null }, { target_slug: "people/ana-lee", link_kind: "plain" }]);
    expect(await mentions("notes/old")).toEqual([]);
    expect(await mentions("notes/other")).toEqual([]);
    expect((await previewMentionsPass(storage)).pages_changed).toBe(0);
  });

  it("does not link a target renamed or retyped between the plan and the page's own write", async () => {
    // Saved with the switch off, so the page has none of these links yet.
    await putPage(storage, { slug: "notes/sync", markdown_body: "Met Ana Lee, Bob Ray and Cat Moe today." });
    await putPage(storage, { slug: "people/ana-lee", type: "person", title: "Ana Lee", markdown_body: "Ana." });
    await putPage(storage, { slug: "people/bob-ray", type: "person", title: "Bob Ray", markdown_body: "Bob." });
    await putPage(storage, { slug: "people/cat-moe", type: "person", title: "Cat Moe", markdown_body: "Cat." });
    process.env.MEMRAIN_GAZETTEER = "1";
    const p = await previewMentionsPass(storage);
    expect(p.links_to_add).toBe(3);
    // Another writer lands after the apply built its plan again, right before the first page's write.
    const engine = storage.engine();
    const real = engine.transaction.bind(engine);
    let raced = false;
    engine.transaction = (async (fn: Parameters<typeof real>[0]) => {
      if (!raced) {
        raced = true;
        await engine.query("UPDATE pages SET title = 'Zed Kim' WHERE slug = 'people/ana-lee'");
        await engine.query("UPDATE pages SET type = 'note' WHERE slug = 'people/bob-ray'");
      }
      return real(fn);
    }) as typeof engine.transaction;
    try {
      await applyMentionsPass(storage, p.plan_hash);
    } finally {
      engine.transaction = real;
    }
    expect(raced).toBe(true);
    expect((await mentions("notes/sync")).map((r) => r.target_slug)).toEqual(["people/cat-moe"]);
  });

  it("never duplicates or removes a mention link it does not own", async () => {
    const e = storage.engine();
    await putPage(storage, { slug: "people/ana-lee", type: "person", title: "Ana Lee", markdown_body: "Ana." });
    await putPage(storage, { slug: "notes/sync", markdown_body: "Met Ana Lee today." });
    await putPage(storage, { slug: "notes/z", markdown_body: "Nothing here." });
    // A manual mention already links notes/sync to Ana; notes/z holds a manual plain link and a stale gazetteer link to one target.
    await e.query(`INSERT INTO links (source_slug, target_slug, type, link_kind, link_source, source_id) VALUES ('notes/sync', 'people/ana-lee', 'mentions', 'plain', 'manual', 'default')`);
    await e.query(`INSERT INTO links (source_slug, target_slug, type, link_kind, link_source, source_id) VALUES ('notes/z', 'people/gone', 'mentions', 'plain', 'manual', 'default')`);
    await e.query(`INSERT INTO links (source_slug, target_slug, type, link_kind, resolution_type, link_source, source_id) VALUES ('notes/z', 'people/gone', 'mentions', 'plain', 'qualified', 'mentions', 'default')`);
    const p = await previewMentionsPass(storage);
    expect(p.items.map((i) => [i.slug, i.add, i.remove])).toEqual([["notes/z", [], ["people/gone"]]]);
    process.env.MEMRAIN_GAZETTEER = "1";
    await applyMentionsPass(storage, p.plan_hash);
    const z = await e.query<{ link_source: string }>(`SELECT link_source FROM links WHERE source_slug = 'notes/z'`);
    expect(z.rows.map((r) => r.link_source)).toEqual(["manual"]);
    expect((await e.query(`SELECT 1 FROM links WHERE source_slug = 'notes/sync' AND type = 'mentions'`)).rows).toHaveLength(1);
  });

  it("leaves an entity page's own names out of its scan, as a save does", async () => {
    await putPage(storage, { slug: "people/sam-lee", type: "person", title: "Sam Lee", markdown_body: "Not to be confused with Sam Lee of Acme." });
    await putPage(storage, { slug: "people/sam-lee-2", type: "person", title: "Sam Lee", markdown_body: "The other one." });
    await putPage(storage, { slug: "notes/q", markdown_body: "Sam Lee called." });
    const p = await previewMentionsPass(storage);
    // Two pages share the name, so a note links neither; each Sam Lee page links the other.
    expect(p.items.map((i) => [i.slug, i.add])).toEqual([["people/sam-lee", ["people/sam-lee-2"]]]);
  });

  it("at the entity cap, scans an entity page with the list a save of it would read", async () => {
    // Cap 2: the two longest names fill the list; leaving the scanned page out lets the next name in.
    await putPage(storage, { slug: "people/alexandra-longname", type: "person", title: "Alexandra Longname", markdown_body: "She met Cy Short." });
    await putPage(storage, { slug: "people/bob-mediumname", type: "person", title: "Bob Mediumname", markdown_body: "Bob." });
    await putPage(storage, { slug: "people/cy-short", type: "person", title: "Cy Short", markdown_body: "Cy." });
    const saved = await buildGazetteer(storage, "people/alexandra-longname", ["default"], 2);
    expect(saved.map((e) => e.slug)).toContain("people/cy-short");
    const p = await previewMentionsPass(storage, { cap: 2 });
    expect(p.gazetteer_capped).toEqual(["default"]);
    expect(p.items.map((i) => [i.slug, i.add])).toEqual([["people/alexandra-longname", ["people/cy-short"]]]);
  });

  it("scopes a run to one source", async () => {
    await putPage(storage, { slug: "people/bo-kim", type: "person", title: "Bo Kim", markdown_body: "Bo.", source_id: "s2" });
    await putPage(storage, { slug: "notes/x", markdown_body: "Bo Kim called.", source_id: "s2" });
    await putPage(storage, { slug: "notes/y", markdown_body: "Bo Kim called." });
    const p = await previewMentionsPass(storage, { sourceId: "s2" });
    expect(p).toMatchObject({ sources: 1, pages_changed: 1, links_to_add: 1 });
    expect(p.sample).toEqual(["s2:notes/x: +1 -0"]);
  });
});
