/**
 * Saving many pages in one call, and everything kept about one person or
 * company that disagrees. Both as the operator and as a limited credential.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { getPage, putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { addFact } from "../src/core/facts.ts";
import { valueHash } from "../src/core/chronicle/ontology.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`writing tools (${name})`, () => {
  let db: Awaited<ReturnType<typeof open>>;
  const grant = (over: Partial<AuthInfo> = {}): AuthInfo =>
    ({ token: "w", clientId: "w", scopes: ["read", "write"], sourceId: "default", allowedSources: ["default"], isPublic: false, ...over });
  const call = async (tool: string, args: Record<string, unknown>, authInfo?: AuthInfo): Promise<Record<string, any>> => {
    const r = await dispatchTool(db.storage, { name: tool, arguments: args }, authInfo ? { authInfo } : {});
    return { isError: r.isError === true, ...JSON.parse(r.content[0]!.text) };
  };
  const versionsOf = async (slug: string) => Number((await db.storage.engine().query<{ n: number }>("SELECT count(*)::int AS n FROM page_versions WHERE slug = $1", [slug])).rows[0]!.n);

  beforeAll(async () => {
    db = await open();
    await registerSource(db.storage.engine(), { id: "other", kind: "vault", pathPrefix: "/other" });
    await putPage(db.storage, { slug: "batch/kept", markdown_body: "Kept." });
    await putPage(db.storage, { slug: "other/page", markdown_body: "Theirs.", source_id: "other" });
  });
  afterAll(async () => { await db.close(); });

  // Value: protects=each page of a batch keeps its own access and version check; fails_when=one refused page stops or carries the
  // others, a page of another source or folder is written, or a retry writes twice; why_new=one call per page; seam=none
  describe("page_put_many", () => {
    it("saves each page on its own and says which were refused and why", async () => {
      const r = await call("page_put_many", { pages: [
        { slug: "batch/one", markdown_body: "One." },
        { slug: "batch/kept", markdown_body: "Lost.", expected_version: 7 },
        { slug: "other/page", markdown_body: "Mine now." },
        { slug: "batch/two", markdown_body: "Two.", nonsense: 1 },
        { slug: "batch/three", markdown_body: "Three." },
      ] }, grant());
      expect(r).toMatchObject({ isError: false, ok: true, saved: 2, failed: 3 });
      expect(r.pages.map((p: any) => [p.slug, p.ok, p.error])).toEqual([
        ["batch/one", true, undefined], ["batch/kept", false, "version_conflict"], ["other/page", false, r.pages[2].error],
        ["batch/two", false, "invalid_params"], ["batch/three", true, undefined],
      ]);
      expect((await getPage(db.storage, "batch/kept"))!.markdown_body).toBe("Kept.");
      expect((await getPage(db.storage, "other/page"))!.markdown_body).toBe("Theirs.");
      expect((await getPage(db.storage, "batch/three"))!.markdown_body).toBe("Three.");
    });
    it("holds every page to the folders a credential may write to, and a reader to none", async () => {
      const r = await call("page_put_many", { pages: [{ slug: "mine/a", markdown_body: "A." }, { slug: "yours/a", markdown_body: "A." }] }, grant({ boundSlugPrefixes: ["mine/"] }));
      expect(r.pages.map((p: any) => p.ok)).toEqual([true, false]);
      expect(await getPage(db.storage, "yours/a")).toBeNull();
      expect((await call("page_put_many", { pages: [{ slug: "mine/b", markdown_body: "B." }] }, grant({ scopes: ["read"] }))).error).toBe("insufficient_scope");
      expect(await getPage(db.storage, "mine/b")).toBeNull();
    });
    it("writes nothing twice when the call is sent again, also with only the rest of the pages", async () => {
      const pages = [{ slug: "batch/r1", markdown_body: "R1." }, { slug: "batch/r2", markdown_body: "R2." }];
      await call("page_put_many", { pages, request_id: "again" }, grant());
      await putPage(db.storage, { slug: "batch/r2", markdown_body: "Changed since." });
      const r = await call("page_put_many", { pages: pages.slice(1), request_id: "again" }, grant());
      expect(r.pages[0]).toMatchObject({ slug: "batch/r2", ok: true, replayed: true });
      expect((await getPage(db.storage, "batch/r2"))!.markdown_body).toBe("Changed since.");
      expect(await versionsOf("batch/r1")).toBe(1);
    });
    it("is an error when no page was saved, and refuses a list it cannot take", async () => {
      expect(await call("page_put_many", { pages: [{ slug: "batch/kept", markdown_body: "x", expected_version: 7 }] })).toMatchObject({ isError: true, error: "version_conflict" });
      const one = { slug: "batch/x", markdown_body: "x" };
      for (const pages of [[], [1], [{ markdown_body: "x" }], [one, one], Array.from({ length: 51 }, (_, i) => ({ slug: `batch/n${i}`, markdown_body: "x" }))]) {
        expect((await call("page_put_many", { pages })).error).toBe("invalid_params");
      }
      expect(await getPage(db.storage, "batch/x")).toBeNull();
    });
  });

  // Value: protects=a page that was written is never reported as not written; fails_when=a failure after the commit turns the answer
  // into an error, so that an app sends the same text again; why_new=each of these tools answered with an error; seam=none
  describe("a failure after the page was saved", () => {
    /** Runs `tool` while every statement that holds `sql` and, if given, names `slug` fails. */
    const failing = async (sql: string, slug: string | null, tool: string, args: Record<string, unknown>) => {
      const engine = db.storage.engine();
      const query = engine.query;
      let failed = 0;
      engine.query = (async (text: string, params?: unknown[]) => {
        if (text.includes(sql) && (slug === null || JSON.stringify(params).includes(slug))) { failed++; throw new Error("derived sync failed"); }
        return query.call(engine, text, params);
      }) as typeof engine.query;
      try {
        const r = await dispatchTool(db.storage, { name: tool, arguments: args });
        expect(failed).toBeGreaterThan(0);
        return { isError: r.isError === true, text: r.content[0]!.text };
      } finally { engine.query = query; }
    };
    const WATERMARK = "links_extracted_at = NOW()";
    it("counts a page in the middle of a batch as saved, says what is unfinished, and goes on", async () => {
      const pages = ["a", "mid", "z"].map((n) => ({ slug: `after/${n}`, markdown_body: `Text ${n}.` }));
      const r = await failing(WATERMARK, "after/mid", "page_put_many", { pages });
      const body = JSON.parse(r.text);
      expect(body).toMatchObject({ ok: true, saved: 3, failed: 0 });
      expect(body.pages[1]).toMatchObject({ slug: "after/mid", ok: true, version_n: 1, created: true });
      expect(body.pages[1].unfinished).toContain("is saved");
      expect(body.pages[0].unfinished).toBeUndefined();
      expect((await getPage(db.storage, "after/mid"))!.markdown_body).toBe("Text mid.");
    });
    it("says so for every tool that writes a page", async () => {
      await putPage(db.storage, { slug: "after/one", markdown_body: "One." });
      await putPage(db.storage, { slug: "after/gone", markdown_body: "Gone." });
      await call("page_delete", { slug: "after/gone" });
      const FACTS_LEFT = "WHERE source_markdown_slug = $1 AND forgotten_at IS NULL";
      const cases: Array<[string, string, Record<string, unknown>, Record<string, unknown>]> = [
        [WATERMARK, "page_put", { markdown_body: "Two." }, { ok: true, version_n: 2 }],
        [WATERMARK, "page_append", { content: "Three." }, { ok: true, version_n: 3 }],
        [WATERMARK, "page_edit", { expected_version: 3, edits: [{ old_text: "Three", new_text: "Four" }] }, { ok: true, version: 4 }],
        [WATERMARK, "page_revert", { version: 2 }, { ok: true, reverted: true }],
        [WATERMARK, "takes_add", { expected_version: 5, claim: "It works", kind: "fact", holder: "world", weight: 1 }, { version_n: 6 }],
        [FACTS_LEFT, "page_restore", { slug: "after/gone" }, { ok: true, restored: true }],
      ];
      for (const [sql, tool, args, want] of cases) {
        const r = await failing(sql, null, tool, { slug: "after/one", ...args });
        expect([tool, r.isError, r.isError ? r.text : ""]).toEqual([tool, false, ""]);
        const body = JSON.parse(r.text);
        expect(body).toMatchObject(want);
        expect(body.unfinished, tool).toContain("is saved");
      }
      expect(await versionsOf("after/one")).toBe(6);
    });
    it("still answers a page that was not written with an error, and says what to do next", async () => {
      const engine = db.storage.engine();
      const transaction = engine.transaction;
      engine.transaction = (async () => { throw new Error("no connection"); }) as typeof engine.transaction;
      let batch: Record<string, any>;
      try { batch = await call("page_put_many", { pages: [{ slug: "after/never", markdown_body: "x" }] }); } finally { engine.transaction = transaction; }
      expect(batch).toMatchObject({ isError: true, saved: 0, failed: 1 });
      expect(batch.pages[0]).toMatchObject({ ok: false, error: "failed", next_step: "read_again" });
      expect(batch.pages[0].suggestion).toContain("page_get");
      expect(await getPage(db.storage, "after/never")).toBeNull();
    });
  });

  // Value: protects="what is not clear about this person?" answered without a model; fails_when=an ended or private value counts as a
  // disagreement, or another person's facts are mixed in; why_new=only numbers were compared per entity; seam=none
  describe("find_contradictions for one entity", () => {
    const fact = async (entity: string, text: string, dimension: string, value: string, over: Record<string, unknown> = {}) => {
      const { id } = await addFact(db.storage, { entity_slug: entity, fact: text, visibility: "world", ...over });
      await db.storage.engine().query("UPDATE entity_facts SET slot_dimension = $2, slot_value = $3, slot_value_hash = $4 WHERE id = $1", [id, dimension, value, valueHash(value)]);
    };
    beforeAll(async () => {
      await fact("people/dora", "Dora is the sales lead", "role", "Sales lead", { valid_from: "2026-02-01" });
      await fact("people/dora", "Dora runs purchasing", "role", "Purchasing", { valid_from: "2026-03-01" });
      await fact("people/dora", "dora is the SALES lead", "role", "sales lead", { valid_from: "2026-01-01" });
      await fact("people/dora", "Dora lives in Ghent", "location", "Ghent", { valid_from: "2026-01-01" });
      await fact("people/dora", "Dora moved to Bruges", "location", "Bruges", { valid_from: "2026-05-01" });
      await fact("people/dora", "Dora works for Acme", "employer", "Acme");
      await fact("people/dora", "Dora works for Hidden", "employer", "Hidden", { visibility: "private" });
      await fact("people/emil", "Emil is the sales lead", "role", "Something else");
      await fact("people/fay", "Fay works for Acme", "employer", "Acme", { valid_from: "2026-01-01" });
      await fact("people/fay", "Fay joins Birch next year", "employer", "Birch", { valid_from: "2999-01-01" });
    });
    it("lists each trait with two values, newest first, with the facts that say so", async () => {
      const r = await call("find_contradictions", { entity_slug: "people/dora" }, grant());
      expect(r).toMatchObject({ isError: false, entity_slug: "people/dora", typed: [], contradictions: [] });
      expect(r.traits.map((t: any) => [t.trait, t.values.map((v: any) => v.value)])).toEqual([["role", ["Purchasing", "Sales lead"]]]);
      expect(r.traits[0].values[1].facts.map((f: any) => f.from)).toEqual(["2026-02-01", "2026-01-01"]);
      const owner = await call("find_contradictions", { entity_slug: "people/dora" });
      expect(owner.traits.map((t: any) => t.trait).sort()).toEqual(["employer", "role"]);
    });
    it("does not count a value that starts later as one that holds now", async () => {
      expect((await call("find_contradictions", { entity_slug: "people/fay" })).traits).toEqual([]);
    });
    it("refuses the filters that belong to the other two lists", async () => {
      for (const extra of [{ slug: "people" }, { severity: "high" }]) expect((await call("find_contradictions", { entity_slug: "people/dora", ...extra })).error).toBe("invalid_params");
    });
  });
});
