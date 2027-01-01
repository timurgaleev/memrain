/**
 * The reading tools over MCP: `fetch`, many pages in one `page_get`, to-dos by
 * person and id, and the field and name filters of `page_list`. Each is run as
 * the owner and as a credential limited to one source.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { counterpartyKey } from "../src/core/loops/signals.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { MAX_ANSWER_BYTES } from "../src/mcp/answer-fit.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`reading tools (${name})`, () => {
  let db: Awaited<ReturnType<typeof open>>;
  /** Reads `default` only, never `other`. */
  const reader: AuthInfo = { token: "r", clientId: "r", scopes: ["read"], sourceId: "default", allowedSources: ["default"], isPublic: false };
  const call = async (tool: string, args: Record<string, unknown>, authInfo?: AuthInfo): Promise<Record<string, any>> => {
    const r = await dispatchTool(db.storage, { name: tool, arguments: args }, authInfo ? { authInfo } : {});
    return { isError: r.isError === true, bytes: Buffer.byteLength(r.content[0]!.text), ...JSON.parse(r.content[0]!.text) };
  };
  const slugs = (r: Record<string, any>) => (r.pages as Array<{ slug: string }>).map((p) => p.slug).sort();
  const loopIds: Record<string, number> = {};

  beforeAll(async () => {
    db = await open();
    const e = db.storage.engine();
    await registerSource(e, { id: "other", kind: "vault", pathPrefix: "/other" });
    const page = (slug: string, title: string, rest: Record<string, unknown> = {}) => putPage(db.storage, { slug, title, markdown_body: `Body of ${title}.`, ...rest });
    await page("plans/alpha", "Alpha plan", { compiled_truth: { status: "active", tags: ["red", "blue"] } });
    await page("plans/beta", "Beta plan", { compiled_truth: { status: "done", year: 2026 } });
    await page("plans/gamma", "Gamma 50% plan", { compiled_truth: { status: "active" } });
    await page("people/anna-berg", "Anna Berg", { type: "person", compiled_truth: { email: "anna@example.invalid" } });
    await page("people/long", "Long", { markdown_body: "Long line of text.\n".repeat(20_000) });
    await page("journal/secret", "Secret alpha", { type: "journal", compiled_truth: { status: "active" } });
    await page("other/alpha", "Other alpha", { source_id: "other", compiled_truth: { status: "active" } });
    for (let i = 0; i < 23; i++) await page(`many/p${String(i).padStart(2, "0")}`, `Many ${i}`, { markdown_body: "Words of a page.\n".repeat(400) });
    const loop = async (key: string, source: string, label: string | null, who: string | null, status = "open") => {
      const r = await e.query<{ id: number }>(
        `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, counterparty_label, counterparty_key, summary, status, opened_at, last_activity_at, closed_at, closed_by)
         VALUES ($1, $2, 'commitment_owed_by_me', 'deterministic', 'mail', $3, $4, $5, $6, NOW(), NOW(), CASE WHEN $6 = 'open' THEN NULL ELSE NOW() END, CASE WHEN $6 = 'open' THEN NULL ELSE 'owner_done' END) RETURNING id`,
        [source, key, label, who === null ? null : counterpartyKey(who), `Promise ${key}`, status]);
      loopIds[key] = Number(r.rows[0]!.id);
    };
    await loop("by-name", "default", "Anna Berg", null);
    await loop("by-mail", "default", "berg office", "anna@example.invalid");
    await loop("joanna", "default", "Joanna Bergman", null);
    await loop("closed", "default", "Anna Berg", null, "done");
    await loop("foreign", "other", "Anna Berg", null);
  });
  afterAll(async () => { await db.close(); });

  // Value: protects=ChatGPT's search + fetch pair; fails_when=the shape changes, a long page cannot be read on, or a page the caller
  // may not read answers other than a missing one; why_new=there was no fetch; seam=none
  describe("fetch", () => {
    it("returns id, title, text, url and metadata, and reads a long page on", async () => {
      const r = await call("fetch", { id: "plans/alpha" });
      expect(r).toMatchObject({ id: "plans/alpha", title: "Alpha plan", text: "Body of Alpha plan.", metadata: { slug: "plans/alpha", source_id: "default" } });
      expect(typeof r.url).toBe("string");
      expect(r.metadata.next_id).toBeUndefined();
      const first = await call("fetch", { id: "people/long" });
      const second = await call("fetch", { id: first.metadata.next_id });
      expect(first.text + second.text).toBe("Long line of text.\n".repeat(20_000));
    });
    it("answers a page out of reach like one that does not exist", async () => {
      const missing = await call("fetch", { id: "void1/alpha" }, reader);
      const closed = await call("fetch", { id: "other/alpha" }, reader);
      expect(missing.isError).toBe(true);
      expect(JSON.stringify(closed)).toBe(JSON.stringify(missing).replaceAll("void1/alpha", "other/alpha"));
      expect((await call("fetch", { id: "journal/secret" }, reader)).error).toBe(missing.error);
    });
  });

  // Value: protects=reading a set of pages in one call; fails_when=a page skips the access check, the answer outgrows the limit, or a
  // page left out is not named; why_new=one call per page; seam=none
  describe("page_get with slugs", () => {
    it("reads a list, marks what it cannot read, and keeps every page's version", async () => {
      const r = await call("page_get", { slugs: ["plans/alpha", "other/alpha", "no/such", "journal/secret"] }, reader);
      expect(r.pages[0]).toMatchObject({ page: { slug: "plans/alpha", markdown_body: "Body of Alpha plan." }, version: 1 });
      expect(r.pages.slice(1)).toEqual(["other/alpha", "no/such", "journal/secret"].map((slug) => ({ slug, error: "not_found", next_step: "fix_call" })));
    });
    it("never answers over the limit, and names the next step for a page that does not fit", async () => {
      const filler = Array.from({ length: 60 }, (_, i) => `void/${"x".repeat(200)}${i}`);
      await putPage(db.storage, { slug: "heavy/quotes", markdown_body: `# Part\n${'"\\" '.repeat(20_000)}` });
      await putPage(db.storage, { slug: "heavy/fields", markdown_body: "Short.", compiled_truth: { note: '"'.repeat(30_000) } });
      const whole = await call("page_get", { slugs: ["heavy/quotes", ...filler] });
      expect(whole.pages[0].page.slug).toBe("heavy/quotes");
      expect(whole.pages[0].page.body_window.length).toBeGreaterThan(1000);
      expect(whole.pages[0].next_offset).toBeGreaterThan(0);
      for (const args of [{ section: "Part" }, { lines: "1-5" }, { grep: "Part", context: 3 }, { slugs: ["heavy/fields"] }]) {
        const r = await call("page_get", { slugs: ["heavy/quotes"], ...args });
        expect(r.bytes, JSON.stringify(args)).toBeLessThanOrEqual(MAX_ANSWER_BYTES);
        expect(r.pages[0]).toMatchObject({ error: "result_too_large", next_step: "fix_call" });
        expect(r.pages[0].suggestion).toContain("page_get");
      }
      expect(whole.bytes).toBeLessThanOrEqual(MAX_ANSWER_BYTES);
    });
    it("keeps what to do next for a page it could not read", async () => {
      const r = await call("page_get", { slugs: ["plans/alpha"], lines: "1-2", section: "Part" });
      expect(r.pages[0]).toMatchObject({ slug: "plans/alpha", error: "invalid_params", next_step: "fix_call" });
      expect(r.pages[0].suggestion).toContain("separate calls");
    });
    it("reads a folder in parts of one size, each page once", async () => {
      const seen: string[] = [];
      let args: Record<string, unknown> | undefined = { slugs: ["many/*"] };
      for (let i = 0; args && i < 10; i++) {
        const r: Record<string, any> = await call("page_get", args);
        expect(r.isError).toBe(false);
        expect(r.bytes).toBeLessThanOrEqual(MAX_ANSWER_BYTES);
        seen.push(...r.pages.map((p: any) => p.page.slug));
        args = r.more?.next.arguments;
      }
      expect(seen).toEqual(Array.from({ length: 23 }, (_, i) => `many/p${String(i).padStart(2, "0")}`));
    });
    it("applies grep to every page and refuses slug with slugs, or neither", async () => {
      const r = await call("page_get", { slugs: ["plans/*"], grep: "Beta" }, reader);
      expect(r.pages.map((p: any) => [p.page.slug, p.total_matches])).toEqual([["plans/alpha", 0], ["plans/beta", 1], ["plans/gamma", 0]]);
      for (const args of [{}, { slug: "plans/alpha", slugs: ["plans/beta"] }, { slugs: [] }, { slugs: ["*"] }, { slugs: [1] }]) expect((await call("page_get", args)).error).toBe("invalid_params");
    });
  });

  // Value: protects="what do I owe Anna?"; fails_when=a namesake is mixed in, a loop of another source is shown, or an id needs its
  // status; why_new=to-dos could not be asked by person or id; seam=none
  describe("loops_list", () => {
    const keys = (r: Record<string, any>) => (r.loops as Array<{ id: number }>).map((l) => Object.keys(loopIds).find((k) => loopIds[k] === Number(l.id))).sort();
    it("finds a person's to-dos by page, name and address, and never a namesake's", async () => {
      for (const person of ["people/anna-berg", "Anna Berg", "anna berg"]) expect(keys(await call("loops_list", { person }, reader))).toEqual(["by-mail", "by-name"]);
      expect(keys(await call("loops_list", { person: "ANNA@example.invalid" }, reader))).toEqual(["by-mail"]);
      expect(keys(await call("loops_list", { person: "Joanna" }, reader))).toEqual(["joanna"]);
      expect(keys(await call("loops_list", { person: "Anna Berg", status: "done" }, reader))).toEqual(["closed"]);
      expect(keys(await call("loops_list", { person: "Nobody (.*" }, reader))).toEqual([]);
    });
    it("finds a to-do behind more than 500 newer ones of people with a similar name", async () => {
      await db.storage.engine().query(
        `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, counterparty_label, summary, status, opened_at, last_activity_at)
         SELECT 'default', 'crowd-' || n, 'commitment_owed_by_me', 'deterministic', 'mail', CASE WHEN n = 0 THEN 'Ärne Öst' ELSE 'Bärne Östling' END, 'Promise ' || n || '.', 'open', NOW(), NOW() - make_interval(mins => CASE WHEN n = 0 THEN 9000 ELSE n END)
           FROM generate_series(0, 510) AS n`);
      const r = await call("loops_list", { person: "ärne öst" }, reader);
      expect(r.loops).toHaveLength(1);
      expect(r.loops[0].summary).toContain("Promise 0.");
      await db.storage.engine().query("DELETE FROM open_loops WHERE dedup_key LIKE 'crowd-%'");
    });
    it("reads one to-do by id, whatever its state, inside the caller's sources", async () => {
      expect(keys(await call("loops_list", { id: loopIds["closed"] }, reader))).toEqual(["closed"]);
      expect(keys(await call("loops_list", { id: loopIds["foreign"] }, reader))).toEqual([]);
    });
  });

  // Value: protects=finding pages by their own fields and by name; fails_when=a wildcard is read as SQL, a filter reaches a page the
  // caller may not read, or a cursor of other filters goes on; why_new=neither filter existed; seam=none
  describe("page_list", () => {
    it("filters by fields: one value, any of several, a value in a list, a number", async () => {
      expect(slugs(await call("page_list", { where: { status: "active" } }, reader))).toEqual(["plans/alpha", "plans/gamma"]);
      expect(slugs(await call("page_list", { where: { status: ["active", "done"] } }, reader))).toEqual(["plans/alpha", "plans/beta", "plans/gamma"]);
      expect(slugs(await call("page_list", { where: { tags: "blue", status: "active" } }, reader))).toEqual(["plans/alpha"]);
      expect(slugs(await call("page_list", { where: { year: 2026 } }, reader))).toEqual(["plans/beta"]);
      for (const where of [{}, { status: { a: 1 } }, { status: [] }, "status"]) expect((await call("page_list", { where })).error).toBe("invalid_params");
    });
    it("finds by part of the name, or by a pattern over the address", async () => {
      expect(slugs(await call("page_list", { name: "ALPHA" }, reader))).toEqual(["plans/alpha"]);
      expect(slugs(await call("page_list", { name: "people/*berg" }, reader))).toEqual(["people/anna-berg"]);
      expect(slugs(await call("page_list", { name: "50%" }, reader))).toEqual(["plans/gamma"]);
      expect(slugs(await call("page_list", { name: "anna_berg" }, reader))).toEqual([]);
    });
    it("goes on only with the same filters", async () => {
      const first = await call("page_list", { name: "plan", limit: 1 });
      expect(first.next_cursor).toBeString();
      expect((await call("page_list", { name: "plan", limit: 1, cursor: first.next_cursor })).isError).toBe(false);
      expect((await call("page_list", { name: "alpha", limit: 1, cursor: first.next_cursor })).isError).toBe(true);
    });
    it("does not let the public entry ask about fields it may not see", async () => {
      const r = await dispatchTool(db.storage, { name: "page_list", arguments: { where: { status: "active" } } }, { isPublic: true });
      expect(JSON.parse(r.content[0]!.text).error).toBe("permission_denied");
    });
  });
});
