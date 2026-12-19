/**
 * putPage's beforeWrite and withinWrite: checks that run in the page's own write transaction.
 *
 * Value: protects=a writer whose condition must hold at commit (evidence still readable, a source still owner-only,
 * an approval not withdrawn, an answer not pinned) can refuse after the row is written and nothing of the write
 * survives; fails_when=the hook runs outside the transaction or a throw leaves the page or its version behind.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { getPage, putPage } from "../src/core/pages.ts";

let tmp: string;
let storage: Storage;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-within-write-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});

afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("putPage beforeWrite and withinWrite", () => {
  it("beforeWrite sees the page as it was, in the write's transaction, and a throw writes nothing", async () => {
    await putPage(storage, { slug: "notes/y", markdown_body: "old", source_id: "default" });
    let seen = "";
    await expect(putPage(storage, {
      slug: "notes/y", markdown_body: "new", source_id: "default",
      beforeWrite: async (tx) => {
        seen = (await tx.query<{ b: string }>(`SELECT markdown_body AS b FROM pages WHERE slug = 'notes/y'`)).rows[0]!.b;
        throw new Error("narrowed");
      },
    })).rejects.toThrow("narrowed");
    expect(seen).toBe("old");
    expect((await getPage(storage, "notes/y"))?.markdown_body).toBe("old");
  });

  it("sees the written row in the transaction, and a throw rolls the whole write back", async () => {
    await putPage(storage, { slug: "notes/x", markdown_body: "first", source_id: "default" });
    let seen = "";
    await expect(putPage(storage, {
      slug: "notes/x", markdown_body: "second", source_id: "default",
      withinWrite: async (tx, written) => {
        seen = (await tx.query<{ b: string }>(`SELECT markdown_body AS b FROM pages WHERE slug = 'notes/x'`)).rows[0]!.b + `@${written.version_n}`;
        await tx.query(`INSERT INTO config (key, value) VALUES ('within-write-test', '1')`);
        throw new Error("refused at commit");
      },
    })).rejects.toThrow("refused at commit");
    expect(seen).toBe("second@2");
    expect((await getPage(storage, "notes/x"))?.markdown_body).toBe("first");
    const e = storage.engine();
    expect((await e.query<{ n: number }>(`SELECT max(version_n)::int AS n FROM page_versions WHERE slug = 'notes/x'`)).rows[0]!.n).toBe(1);
    expect((await e.query(`SELECT 1 FROM config WHERE key = 'within-write-test'`)).rows).toEqual([]);
  });
});
