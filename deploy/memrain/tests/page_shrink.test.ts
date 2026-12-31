import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { getPage, pageVersions, putPage } from "../src/core/pages.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

setDefaultTimeout(60000);
const policy = process.env.MEMRAIN_REQUIRE_WRITE_PRECONDITION;
const mirrorSync = process.env.MEMRAIN_PAGE_MIRROR_SYNC;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) {
  describe(`large page replacement (${name})`, () => {
    let db: Awaited<ReturnType<typeof open>>;
    // The search index is queued and never built here: building it asks AWS for embeddings.
    beforeEach(async () => { process.env.MEMRAIN_PAGE_MIRROR_SYNC = "0"; db = await open(); });
    afterEach(async () => {
      if (policy === undefined) delete process.env.MEMRAIN_REQUIRE_WRITE_PRECONDITION;
      else process.env.MEMRAIN_REQUIRE_WRITE_PRECONDITION = policy;
      if (mirrorSync === undefined) delete process.env.MEMRAIN_PAGE_MIRROR_SYNC;
      else process.env.MEMRAIN_PAGE_MIRROR_SYNC = mirrorSync;
      await db.close();
    });

    it("refuses a truncated replacement without changing body, hash or history", async () => {
      const body = "A long authored paragraph.\n".repeat(1500);
      await putPage(db.storage, { slug: "notes/large", markdown_body: body });
      const before = await getPage(db.storage, "notes/large");
      const versions = await pageVersions(db.storage, "notes/large");
      await expect(putPage(db.storage, {
        slug: "notes/large", markdown_body: "just a fragment", expectedVersion: 1, preconditionPolicy: "warn",
      })).rejects.toMatchObject({ code: "page_shrink_refused" });
      expect(await getPage(db.storage, "notes/large")).toEqual(before);
      expect(await pageVersions(db.storage, "notes/large")).toEqual(versions);
    });

    it("uses UTF-8 bytes for the threshold and replacement ratio", async () => {
      await putPage(db.storage, { slug: "notes/unicode", markdown_body: "界".repeat(12000) });
      await expect(putPage(db.storage, {
        slug: "notes/unicode", markdown_body: "x".repeat(17000), preconditionPolicy: "warn",
      })).rejects.toMatchObject({ code: "page_shrink_refused" });
    });

    it("allows exactly 32 KiB stored and exactly half of a larger body", async () => {
      for (const [slug, oldBytes, newBytes] of [["notes/threshold", 32768, 1], ["notes/half", 40000, 20000]] as const) {
        await putPage(db.storage, { slug, markdown_body: "x".repeat(oldBytes) });
        await putPage(db.storage, { slug, markdown_body: "y".repeat(newBytes), preconditionPolicy: "warn" });
        expect((await getPage(db.storage, slug))!.markdown_body).toHaveLength(newBytes);
      }
    });

    it("preserves internal replacement and metadata-only update behavior", async () => {
      await putPage(db.storage, { slug: "notes/internal", markdown_body: "x".repeat(40000) });
      await putPage(db.storage, { slug: "notes/internal", title: "New title", preconditionPolicy: "warn" });
      expect((await getPage(db.storage, "notes/internal"))!.markdown_body).toHaveLength(40000);
      await putPage(db.storage, { slug: "notes/internal", markdown_body: "short internal projection" });
      expect((await getPage(db.storage, "notes/internal"))!.markdown_body).toBe("short internal projection");
    });

    /** One page_put as an app sends it, answered with its parsed result. */
    const put = async (slug: string, markdown_body: string, extra: Record<string, unknown> = {}) => {
      const r = await dispatchTool(db.storage, { name: "page_put", arguments: { slug, markdown_body, ...extra } });
      return JSON.parse(r.content[0]!.text) as { error?: string; changed?: boolean; suggestion?: string };
    };
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `Line ${i} of the minutes.`).join("\n");

    // Value: protects=a page longer than one page_get answer is never replaced by the part a client holds;
    // fails_when=a part passes because a line was added to it, or because the call says force;
    // why_new=the half rule was the only guard; seam=none
    it("refuses every shorter text for a page that does not fit one page_get, unless allow_shrink says so", async () => {
      const body = lines(12_000);
      await putPage(db.storage, { slug: "notes/parts", markdown_body: body });
      const got = await dispatchTool(db.storage, { name: "page_get", arguments: { slug: "notes/parts" } });
      const { page, next_offset } = JSON.parse(got.content[0]!.text) as { page: { body_window: string }; next_offset: number };
      expect(next_offset).toBeGreaterThan(Buffer.byteLength(body) / 2);
      const part = page.body_window;
      for (const policy of ["off", "warn", "refuse"]) {
        process.env.MEMRAIN_REQUIRE_WRITE_PRECONDITION = policy;
        for (const text of [part, `${part}\nOne line more.`, part.replace("Line 3 ", "Row 3 "), body.slice(5_000), body.replace("Line 7 of the minutes.\n", "")]) {
          expect((await put("notes/parts", text, { expected_version: 1 })).error).toBe("page_shrink_refused");
          expect((await put("notes/parts", text, { force: true })).error).toBe("page_shrink_refused");
        }
      }
      expect((await getPage(db.storage, "notes/parts"))!.markdown_body).toBe(body);
      const { suggestion } = await put("notes/parts", part, { expected_version: 1 });
      for (const way of ["page_edit", "page_append", "allow_shrink"]) expect(suggestion).toContain(way);
      expect((await put("notes/parts", `${body}\nOne line more.`, { expected_version: 1 })).changed).toBe(true);
      expect((await put("notes/parts", part, { expected_version: 2, allow_shrink: true })).changed).toBe(true);
    });

    // Value: protects=a page read in windows of 128 KB is not replaced by one of them; fails_when=only pages over one
    // page_get answer are guarded, or a real edit is refused; why_new=the guard began at 256 KB; seam=none
    it("refuses an unchanged piece of a page over 128 KB, and takes an edited text", async () => {
      const body = lines(9_000);
      expect(Buffer.byteLength(body)).toBeLessThan(256 * 1024);
      await putPage(db.storage, { slug: "notes/windows", markdown_body: body });
      const got = await dispatchTool(db.storage, { name: "page_get", arguments: { slug: "notes/windows", max_bytes: 131_072 } });
      const piece = (JSON.parse(got.content[0]!.text) as { page: { body_window: string } }).page.body_window;
      for (const text of [piece, `${piece}\n`, body.slice(5_000)]) {
        expect((await put("notes/windows", text, { expected_version: 1 })).error).toBe("page_shrink_refused");
      }
      expect((await put("notes/windows", body.replace("Line 7 of the minutes.\n", ""), { expected_version: 1 })).changed).toBe(true);
      expect((await put("notes/windows", "", { expected_version: 2, allow_empty_body: true })).changed).toBe(true);
      const small = lines(4_000);
      await putPage(db.storage, { slug: "notes/small", markdown_body: small });
      expect((await put("notes/small", small.slice(5_000), { expected_version: 1 })).changed).toBe(true);
    });

    it("returns byte counts through MCP and accepts an explicit shrink override", async () => {
      process.env.MEMRAIN_REQUIRE_WRITE_PRECONDITION = "warn";
      await putPage(db.storage, { slug: "notes/mcp", markdown_body: "x".repeat(40000) });
      const args = { slug: "notes/mcp", markdown_body: "short", expected_version: 1 };
      const refused = await dispatchTool(db.storage, { name: "page_put", arguments: args });
      expect(refused.isError).toBe(true);
      expect(JSON.parse(refused.content[0]!.text)).toMatchObject({
        error: "page_shrink_refused", stored_bytes: 40000, content_bytes: 5,
      });
      const accepted = await dispatchTool(db.storage, {
        name: "page_put", arguments: { ...args, allow_shrink: true },
      });
      expect(accepted.isError).toBeFalsy();
      expect((await getPage(db.storage, "notes/mcp"))!.markdown_body).toBe("short");
    });
  });
}
