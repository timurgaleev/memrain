/**
 * `memrain export` — dumps live pages to a markdown tree, scoped by --source.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { putPage } from "../src/core/pages.ts";
import { runExport } from "../src/commands/export.ts";

let tmp: string;
let storage: Storage;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-export-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});
afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("runExport", () => {
  it("writes one markdown file per page, mirroring slug dirs", async () => {
    await putPage(storage, {
      slug: "people/alice",
      type: "person",
      title: "Alice",
      markdown_body: "# Alice\n\nWorks on the platform.",
    });
    const out = join(tmp, "dump");
    await runExport({ dir: out, storage });
    const fp = join(out, "people/alice.md");
    expect(existsSync(fp)).toBe(true);
    const md = readFileSync(fp, "utf-8");
    expect(md).toContain("---\ntitle: \"Alice\"\ntype: person\n---");
    expect(md).toContain("Works on the platform.");
  });

  it("quotes every title, so one that reads as another YAML type stays text", async () => {
    const titles = ["true", "null", "42", "- a dash"];
    for (const [i, title] of titles.entries()) await putPage(storage, { slug: `notes/t${i}`, type: "note", title, markdown_body: "x" });
    const out = join(tmp, "dump");
    await runExport({ dir: out, storage });
    for (const [i, title] of titles.entries()) {
      expect(readFileSync(join(out, `notes/t${i}.md`), "utf-8")).toContain(`title: ${JSON.stringify(title)}\n`);
    }
  });

  it("does not follow a link in the export folder that leads outside it", async () => {
    await putPage(storage, { slug: "notes/a", type: "note", markdown_body: "one" });
    await putPage(storage, { slug: "people/b", type: "person", markdown_body: "two" });
    const out = join(tmp, "dump");
    const elsewhere = join(tmp, "elsewhere");
    mkdirSync(out);
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(out, "notes"));
    await runExport({ dir: out, storage });
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(existsSync(join(out, "people/b.md"))).toBe(true);
  });

  it("--source scopes the dump to one tenant", async () => {
    for (const id of ["src-a", "src-b"]) {
      await storage.engine().query(
        "INSERT INTO sources (id, kind, path_prefix) VALUES ($1, 'other', $2) ON CONFLICT (id) DO NOTHING",
        [id, `/${id}`],
      );
    }
    await putPage(storage, { slug: "notes/a", type: "note", markdown_body: "tenant A", source_id: "src-a" });
    await putPage(storage, { slug: "notes/b", type: "note", markdown_body: "tenant B", source_id: "src-b" });
    const out = join(tmp, "dump");
    await runExport({ dir: out, sourceIds: ["src-a"], storage });
    expect(existsSync(join(out, "notes/a.md"))).toBe(true);
    expect(existsSync(join(out, "notes/b.md"))).toBe(false);
  });
});
