/**
 * What the owner takes out of the panel or takes back in it: POST /admin/api/pages/download (http/page-download.ts) and
 * /admin/api/facts/forgettable and /:id/forget (http/fact-forget.ts).
 * Value: protects=the owner getting every page the panel shows and no other, never an archive that looks complete when it
 * is not, and a forgotten fact staying forgotten with its copies; fails_when=a page the panel hides is in the archive, a
 * session that ended while it ran does not stop it, two pages land on one file name, a download leaves no line, or a fact
 * the panel hides is forgotten or told apart from one that does not exist; why_new=both routes are new; seam=none
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { deletePage, putPage } from "../src/core/pages.ts";
import { addFact } from "../src/core/facts.ts";
import { extractFactsOnDemand } from "../src/core/facts-extract.ts";
import { forgetFact } from "../src/core/facts-recall.ts";
import { getBrainHotMemoryMeta } from "../src/core/hot-memory-meta.ts";
import { addRule, setFolderRulesEnabled, vouchPages } from "../src/core/folder-rules.ts";
import { ZipArchive } from "../src/core/file-extract/zip.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import { FileNames, pageDownload } from "../src/http/page-download.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";

setDefaultTimeout(120_000);

const HOST = "https://brain.example.test";
const BY = { actor: "ops", via: "cli" } as const;
const INTERNAL = { MEMRAIN_INTERNAL_TOKEN: "own-pages-internal" };
type Json = Record<string, any>;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`the owner's own pages and facts (${name})`, () => {
  let db: { storage: Storage; close: () => Promise<void> };
  let e: Engine;
  let signedIn = true;

  const request = async (path: string, method = "POST", origin = HOST): Promise<Response> => {
    const req = new Request(`${HOST}/admin/api/${path}`, { method, headers: { origin, "content-type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) });
    return (await handleAdminApi(req, new URL(req.url), { storage: db.storage, publicUrl: HOST, requireAdmin: () => signedIn }))!;
  };
  const page = (slug: string, markdown_body = `Text of ${slug}.`, source_id = "default") => putPage(db.storage, { slug, source_id, markdown_body, title: slug });

  beforeAll(async () => {
    db = await open();
    e = db.storage.engine();
    await registerSource(e, { id: "work", kind: "vault", pathPrefix: "/work" });
  });
  afterEach(() => { signedIn = true; });
  afterAll(() => db.close());

  describe("downloading pages", () => {
    const ask = () => request("pages/download");
    const files = async (res: Response): Promise<Record<string, string>> => {
      expect([res.status, res.headers.get("content-type")]).toEqual([200, "application/zip"]);
      const zip = ZipArchive.open(new Uint8Array(await res.arrayBuffer()));
      return Object.fromEntries(zip.names().map((n) => [n, zip.readText(n, 50_000_000)!]));
    };
    const lines = async () => (await e.query<{ actor: string; after: Json }>(`SELECT actor, after FROM collection_audit WHERE action = 'pages_download' ORDER BY id`)).rows;
    /** Reads the first part, does `then`, and reads on; the text of what broke it, or "complete". */
    const during = async (res: Response, then: () => unknown): Promise<string> => {
      const reader = res.body!.getReader();
      await reader.read();
      await then();
      try {
        while (!(await reader.read()).done);
        return "complete";
      } catch (err) {
        return (err as Error).message;
      }
    };
    afterEach(() => e.query(`DELETE FROM pages`));

    it("is a complete archive of no pages while there are none", async () => {
      const got = await files(await ask());
      expect(Object.keys(got)).toEqual(["manifest.json"]);
      expect(JSON.parse(got["manifest.json"]!)).toMatchObject({ pages: 0 });
      await e.query(`DELETE FROM collection_audit`);
    });

    it("holds every page of every source the panel shows, and leaves a line with counts only", async () => {
      await page("notes/plan", "Tomatoes in the north bed.");
      await page("notes/con");
      await page("notes/shared", undefined, "work");
      await page("notes/gone");
      await deletePage(db.storage, "notes/gone");
      const got = await files(await ask());
      // A name Windows keeps for itself is changed; a deleted page is left out.
      expect(Object.keys(got).sort()).toEqual(["manifest.json", "notes/con-.md", "notes/plan.md", "notes/shared.md"]);
      expect(got["notes/plan.md"]).toBe(`---\ntitle: "notes/plan"\ntype: note\n---\n\nTomatoes in the north bed.\n`);
      expect(JSON.parse(got["manifest.json"]!)).toMatchObject({
        what: "Every page you read in Admin.", pages: 3, renamed_total: 1, renamed_list_complete: true, renamed: [{ page: "notes/con", file: "notes/con-.md" }],
      });
      expect(await lines()).toEqual([{ actor: "admin", after: { result: "complete", pages: 3 } }]);
    });

    it("leaves out a folder a rule closes, as the panel does", async () => {
      await page("vault/open");
      await page("closed/one");
      for (const prefix of ["vault/", "closed/"]) await vouchPages(e, { source: "default", prefix }, BY);
      await addRule(e, { source: "default", prefix: "closed/", readers: ["member:nobody"] }, BY);
      await setFolderRulesEnabled(e, true, BY, INTERNAL);
      try {
        const names = Object.keys(await files(await ask()));
        expect([names.includes("vault/open.md"), names.includes("closed/one.md")]).toEqual([true, false]);
      } finally {
        await setFolderRulesEnabled(e, false, BY, INTERNAL);
      }
    });

    it("stops without an end when a right or the session goes while it runs, or the connection breaks, and allows one at a time", async () => {
      // Two parts of 1.5 MB, so there is a second batch to stop before.
      for (const n of [1, 2]) await page(`long/${n}`, `${n} `.repeat(750_000));
      const before = (await lines()).length;
      const first = await ask();
      const second = await ask();
      expect([second.status, await second.json()]).toMatchObject([409, { error: "download_running" }]);
      expect(await during(first, () => undefined)).toBe("complete");

      expect(await during(await ask(), () => { signedIn = false; })).toBe("the download stopped");
      expect((await ask()).status).toBe(401);
      signedIn = true;
      try {
        expect(await during(await ask(), () => setFolderRulesEnabled(e, true, BY, INTERNAL))).toBe("the download stopped");
      } finally {
        await setFolderRulesEnabled(e, false, BY, INTERNAL);
      }
      const reader = (await ask()).body!.getReader();
      await reader.read();
      await reader.cancel();
      expect((await lines()).slice(before).map((l) => [l.after.result, l.after.reason ?? null]))
        .toEqual([["complete", null], ["stopped", "access"], ["stopped", "access"], ["stopped", "connection"]]);
      // Nothing keeps the next one waiting.
      expect(Object.keys(await files(await ask()))).toEqual(["long/1.md", "long/2.md", "manifest.json"]);
    });

    it("counts every changed name and says when the list of them is cut", async () => {
      await e.query(`INSERT INTO pages (slug, type, title, markdown_body, content_hash, source_id)
                     SELECT 'con/page-' || n, 'note', 'Page ' || n, 'Text', 'h' || n, 'default' FROM generate_series(1, 1001) n`);
      const made = JSON.parse((await files(await ask()))["manifest.json"]!) as Json;
      expect([made.pages, made.renamed_total, made.renamed_list_complete, made.renamed.length]).toEqual([1001, 1001, false, 1000]);
    });

    it("starts only from its button in the panel", async () => {
      const get = new Request(`${HOST}/admin/api/pages/download`);
      expect((await handleAdminApi(get, new URL(get.url), { storage: db.storage, publicUrl: HOST, requireAdmin: () => true }))!.status).toBe(405);
      expect((await request("pages/download", "POST", "https://elsewhere.test")).status).toBe(403);
    });
  });

  describe("forgetting a fact", () => {
    const ABOUT = "people/quinn";
    const NONE = { status: 404, body: { error: "not_found", message: "There is no such fact among those you can forget." } };
    const put = async (fact: string, more: Json = {}) =>
      Number((await addFact(db.storage, { entity_slug: ABOUT, fact, source_id: "default", visibility: "world", ...more } as never)).id);
    /** A copy as an older release left it: the same claim twice, both in force. */
    const copyOf = async (id: number) => Number((await e.query<{ id: string }>(
      `INSERT INTO entity_facts (entity_slug, fact, source_id, visibility)
       SELECT entity_slug, upper(fact), source_id, visibility FROM entity_facts WHERE id = $1 RETURNING id::text AS id`, [id])).rows[0]!.id);
    const live = async (...ids: number[]) => (await e.query<{ id: string }>(
      `SELECT id::text AS id FROM entity_facts WHERE id = ANY($1::bigint[]) AND forgotten_at IS NULL ORDER BY id`, [ids])).rows.map((r) => Number(r.id));
    const answer = async (res: Response) => ({ status: res.status, body: await res.json() as Json });
    const forget = async (id: number | string) => answer(await request(`facts/${id}/forget`));
    const may = async (...ids: number[]) => (await answer(await request(`facts/forgettable?ids=${ids.join(",")}`, "GET"))).body.ids as number[];

    afterEach(async () => {
      for (const t of ["fact_withdrawals", "entity_facts"]) await e.query(`DELETE FROM ${t} WHERE entity_slug = $1`, [ABOUT]);
    });

    it("forgets a fact with its copies, keeps the page, and never takes the claim in again", async () => {
      await page("notes/quinn");
      const id = await put("Quinn keeps bees", { source_slug: "notes/quinn" });
      const copy = await copyOf(id);
      const other = await put("Quinn keeps goats", { source_id: "work" });
      expect(await may(id, copy, other)).toEqual([id, copy, other]);
      expect(await forget(id)).toEqual({ status: 200, body: { status: "forgotten", copies: 1 } });
      expect(await live(id, copy, other)).toEqual([other]);
      expect(await may(id, copy, other)).toEqual([other]);
      expect((await e.query(`SELECT 1 FROM pages WHERE slug = 'notes/quinn' AND deleted_at IS NULL`)).rows).toHaveLength(1);
      // The nightly reading of the page finds the claim again, beside one it has not seen.
      await page(ABOUT);
      const again = await extractFactsOnDemand("Quinn keeps bees and sheep", {
        persist: true, storage: db.storage, visibility: "world", sourceId: "default",
        sonnetFn: async () => ({
          text: JSON.stringify({ facts: ["Quinn  keeps BEES", "Quinn keeps sheep"].map((fact) => ({ fact, kind: "fact", entity: ABOUT, confidence: 0.9, notability: "medium" })) }),
          modelId: "test", usage: { inputTokens: 1, outputTokens: 1 },
        }),
      } as never);
      expect(again).toMatchObject({ written: 1 });
      const inForce = (await e.query<{ fact: string }>(`SELECT fact FROM entity_facts WHERE entity_slug = $1 AND forgotten_at IS NULL ORDER BY fact`, [ABOUT])).rows.map((r) => r.fact);
      expect(inForce).toEqual(["Quinn keeps goats", "Quinn keeps sheep"]);
    });

    it("answers a second click plainly, and two at once forget it one time", async () => {
      const id = await put("Quinn sails");
      const both = await Promise.all([forget(id), forget(id)]);
      expect(both.map((r) => [r.status, r.body.status]).sort()).toEqual([[200, "forgotten"], [200, "gone"]]);
      expect(await forget(id)).toEqual({ status: 200, body: { status: "gone" } });
      expect((await e.query(`SELECT 1 FROM fact_withdrawals WHERE entity_slug = $1`, [ABOUT])).rows).toHaveLength(1);
    });

    it("says what went when the fact on screen was replaced meanwhile, and stops handing it to apps", async () => {
      const was = process.env.MEMRAIN_HOT_MEMORY_META;
      process.env.MEMRAIN_HOT_MEMORY_META = "1";
      try {
        const old = await put("Quinn plays chess");
        await forgetFact(db.storage, old, { cause: "supersede" });
        const now = await put("Quinn plays chess");
        const handed = async () => JSON.stringify(await getBrainHotMemoryMeta(db.storage, { sourceIds: ["default"] }) ?? {});
        expect(await handed()).toContain("Quinn plays chess");
        expect(await forget(old)).toEqual({ status: 200, body: { status: "forgotten", copies: 1 } });
        expect(await live(old, now)).toEqual([]);
        expect(await handed()).not.toContain("Quinn plays chess");
      } finally {
        if (was === undefined) delete process.env.MEMRAIN_HOT_MEMORY_META; else process.env.MEMRAIN_HOT_MEMORY_META = was;
      }
    });

    it("answers for a fact out of a closed folder as for one that does not exist, and changes nothing", async () => {
      await page("sealed/pay", "Quinn earns much.");
      const id = await put("Quinn earns much", { source_slug: "sealed/pay" });
      expect(await may(id)).toEqual([id]);
      await addRule(e, { source: "default", prefix: "sealed/", readers: ["member:nobody"] }, BY);
      await setFolderRulesEnabled(e, true, BY, INTERNAL);
      try {
        expect([await may(id), await forget(id), await live(id)]).toEqual([[], NONE, [id]]);
      } finally {
        await setFolderRulesEnabled(e, false, BY, INTERNAL);
      }
      for (const no of [987_654_321, "0", "x", "1e3", "9999999999999999999"]) expect([no, await forget(no)]).toEqual([no, NONE]);
    });

    it("refuses a list that is not one, another origin, and a caller who is signed out", async () => {
      const id = await put("Quinn waits");
      for (const ids of ["", "x", "1,,2", Array.from({ length: 201 }, (_, i) => i + 1).join(",")]) {
        expect([ids.slice(0, 9), (await request(`facts/forgettable?ids=${ids}`, "GET")).status]).toEqual([ids.slice(0, 9), 400]);
      }
      expect((await request(`facts/${id}/forget`, "GET")).status).toBe(405);
      expect((await request(`facts/${id}/forget`, "POST", "https://elsewhere.test")).status).toBe(403);
      signedIn = false;
      expect([(await request(`facts/${id}/forget`)).status, (await request(`facts/forgettable?ids=${id}`, "GET")).status]).toEqual([401, 401]);
      expect(await live(id)).toEqual([id]);
    });

    it("records the act with no word of the fact", async () => {
      const id = await put("Quinn hides gold");
      const was = process.env.MEMRAIN_REQUEST_LOG_DB;
      delete process.env.MEMRAIN_REQUEST_LOG_DB;
      try {
        // The calls before this one are written after their answers.
        await Bun.sleep(100);
        await e.query(`DELETE FROM mcp_request_log`);
        expect((await forget(id)).status).toBe(200);
        let rows: Json[] = [];
        for (let i = 0; i < 100 && rows.length < 1; i++) {
          await Bun.sleep(20);
          rows = (await e.query<Json>(`SELECT agent_name, operation, status, params::text AS params FROM mcp_request_log`)).rows;
        }
        expect(rows.map((r) => [r.agent_name, r.operation, r.status])).toEqual([["admin-panel", "forget_fact", "success"]]);
        expect(JSON.stringify(rows)).not.toContain("gold");
      } finally {
        if (was !== undefined) process.env.MEMRAIN_REQUEST_LOG_DB = was;
      }
    });
  });
});

it("names files so that none covers another and every system can hold them", () => {
  const names = new FileNames();
  const long = "é".repeat(200);
  expect(["a/caf\u00E9", "a/cafe\u0301", "a/caf\u00E9-2", "com1/x", "A/CAF\u00C9"].map((s) => names.of(s)))
    .toEqual(["a/café.md", "a/café-2.md", "a/café-2-2.md", "com1-/x.md", "A/CAFÉ-3.md"]);
  const cut = [names.of(`${long}1`), names.of(`${long}2`)];
  expect(new Set(cut).size).toBe(2);
  for (const n of cut) expect(Buffer.byteLength(n)).toBeLessThan(255);
  // Names a Mac or Windows takes for one: small letters alone keep these apart.
  const folded = ["g/\u03C2", "g/\u03C3", "g/\u03A3", "g/\u017F", "g/S", "g/\u1E9E", "g/ss", "g/\u212B", "g/a\u030A"].map((s) => names.of(s));
  expect(folded).toEqual(["g/\u03C2.md", "g/\u03C3-2.md", "g/\u03A3-3.md", "g/\u017F.md", "g/S-2.md", "g/\u1E9E.md", "g/ss-2.md", "g/\u00C5.md", "g/\u00E5-2.md"]);
});

// The last line is being written while the owner closes the page: the slow write is held here.
it.each([["complete", ["complete"]], ["stopped", ["complete", "stopped"]]] as const)("writes one ending for a download cancelled while its line is written; the write %s", async (ends, tried) => {
  const log: string[] = [];
  let begin!: () => void;
  let release!: () => void;
  const begun = new Promise<void>((r) => { begin = r; });
  const held = new Promise<void>((r) => { release = r; });
  const engine = { query: async (sql: string, params: unknown[]) => {
    if (sql.includes("INSERT INTO collection_audit")) {
      const { result } = JSON.parse(params[6] as string) as { result: string };
      log.push(result);
      if (result === "complete") {
        begin();
        await held;
        if (ends === "stopped") throw new Error("db down");
      }
    }
    return { rows: [] };
  } };
  const start = () => pageDownload(new Request("http://localhost/x", { method: "POST" }), { engine: () => engine } as never, () => true);
  const reader = (await start()).body!.getReader();
  const read = reader.read().catch(() => null);
  await begun;
  await reader.cancel();
  release();
  await read;
  await Bun.sleep(20);
  expect(log).toEqual([...tried]);
  const next = await start();
  expect(next.status).toBe(200);
  await next.body!.cancel();
});
