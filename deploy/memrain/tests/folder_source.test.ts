/**
 * Folder sources end to end on PGLite: a temp directory mirrored into pages,
 * then edited, renamed, emptied, unplugged and pruned, with the CLI's add and
 * status on top. The push client is covered in folder_push.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { runMigrationsSwitched } from "./helpers/collections.ts";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { getPageExact, pageVersions, renamePage } from "../src/core/pages.ts";
import { OperationError } from "../src/core/operation-error.ts";
import { getSource } from "../src/core/sources.ts";
import { addFolderSource, folderFileSummary, getFolderSource, upsertFolderFile } from "../src/core/folder-source.ts";
import { folderMassDelete, syncFolderSource } from "../src/core/folder-sync.ts";
import { folderSlug, isExcluded, isIncluded } from "../src/core/folder-files.ts";
import { runFolder, runSourcesAdd } from "../src/commands/folder.ts";
import { discoverMigrations, revertMigration, runMigrations } from "../src/core/migrate.ts";
import { deterministicEmbed } from "./det-embed.ts";

const embedFn = async (t: string) => deterministicEmbed(t);

let tmp: string;
let storage: Storage;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-folder-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

/** A fresh folder with `files` (relative path -> content) under the test dir. */
function folder(name: string, files: Record<string, string | Uint8Array>): string {
  const root = join(tmp, name);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  mkdirSync(root, { recursive: true });
  return root;
}

const sync = (id: string, allowMassDelete = false) => syncFolderSource(storage, id, { embedFn, allowMassDelete });
const live = async (slug: string) => (await getPageExact(storage, slug))?.markdown_body ?? null;
const deletedAt = async (slug: string) =>
  (await storage.engine().query<{ deleted_at: string | null }>(`SELECT deleted_at::text AS deleted_at FROM pages WHERE slug = $1`, [slug])).rows[0]?.deleted_at;

async function quietly<T>(fn: () => Promise<T>): Promise<{ value: T; out: string }> {
  const lines: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((...a: unknown[]) => { lines.push(a.join(" ")); });
  try {
    return { value: await fn(), out: lines.join("\n") };
  } finally {
    spy.mockRestore();
  }
}

describe("folder matching and slugs", () => {
  // Value: protects=the default excludes and include/exclude glob scoping; fails_when=a dotfile, a lock
  // file or node_modules is synced, or a bare pattern stops matching nested names; why_new=new module; seam=none
  it("drops dotfiles, lock and temp files and node_modules, and scopes bare patterns to one name", () => {
    const rules = { include: [], exclude: ["drafts"] };
    for (const [rel, name] of [[".git", ".git"], ["a/.~lock.x.odt#", ".~lock.x.odt#"], ["~$report.docx", "~$report.docx"],
      ["x.tmp", "x.tmp"], ["node_modules", "node_modules"], ["notes/drafts", "drafts"]]) {
      expect(isExcluded(rel!, name!, rules)).toBe(true);
    }
    expect(isExcluded("notes/a.md", "a.md", rules)).toBe(false);
    const only = { include: ["*.md", "docs/**/*.pdf"], exclude: [] };
    expect(isIncluded("deep/x/a.md", "a.md", only)).toBe(true);
    expect(isIncluded("docs/q3/r.pdf", "r.pdf", only)).toBe(true);
    expect(isIncluded("other/r.pdf", "r.pdf", only)).toBe(false);
  });

  // Value: protects=one page per file; fails_when=two paths that slugify alike share a page; why_new=new; seam=none
  it("keeps two paths that slugify alike apart with a path hash", () => {
    const first = folderSlug("share", "Q3 Report.pdf");
    expect(first).toBe("folders/share/q3-report-pdf");
    const second = folderSlug("share", "q3-report.pdf", s => s === first);
    expect(second).not.toBe(first);
    expect(second.startsWith(`${first}-`)).toBe(true);
    expect(folderSlug("share", `${"long-name/".repeat(40)}x.md`).length).toBeLessThanOrEqual(256);
  });

  // Value: protects=the reindex mass-delete rule applied to folders; fails_when=the thresholds drift; why_new=new; seam=none
  it("applies the reconcile-deletes thresholds", () => {
    expect(folderMassDelete(1, 1)).toBe(false);
    expect(folderMassDelete(2, 4)).toBe(true);
    expect(folderMassDelete(2, 10)).toBe(false);
    expect(folderMassDelete(51, 1000)).toBe(true);
  });
});

describe("folder sync (PGLite)", () => {
  // Value: protects=add -> one page per readable file, provenance, reasons for the rest; fails_when=an excluded
  // file is synced, an unreadable one gets a page or no reason, or a document skips extraction; why_new=new; seam=none
  it("adds a folder, writes one page per file with provenance, and reports the files it cannot read", async () => {
    const root = folder("docs", {
      "a.md": "# Alpha\n\nfirst note",
      "sub/b.txt": "bravo text",
      "page.html": "<html><body><h1>Title</h1><p>Hello <b>web</b></p><script>x()</script></body></html>",
      "photo.png": new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0, 0, 0, 0, 1, 2, 3, 0, 0, 0]),
      ".hidden.md": "secret-ish",
      "node_modules/pkg/readme.md": "vendored",
      "~$a.docx": "lock",
    });
    const { value: code, out } = await quietly(() => runSourcesAdd({ kind: "folder", path: root, id: "docs", storage }));
    expect(code).toBe(0);
    expect(JSON.parse(out).source.root_path).toBe(root);
    expect((await getSource(storage.engine(), "docs"))?.kind).toBe("folder");

    const r = await sync("docs");
    expect(r).toMatchObject({ status: "partial", scanned: 4, created: 3, failed: 1 });
    expect(r.failures).toEqual([{ path: "photo.png", code: "unsupported", reason: "not a supported document format (extractor formats r2)" }]);
    expect(await live("folders/docs/a-md")).toBe("# Alpha\n\nfirst note");
    expect(await live("folders/docs/sub/b-txt")).toBe("bravo text");
    const html = await live("folders/docs/page-html");
    expect(html).toContain("Hello web");
    expect(html).not.toContain("x()");
    const page = await getPageExact(storage, "folders/docs/a-md");
    expect(page?.source_id).toBe("docs");
    expect(page?.compiled_truth.source_file).toMatchObject({ root, path: "a.md", size: 19, format: "text" });
    expect(await getPageExact(storage, "folders/docs/hidden-md")).toBeNull();

    const summary = await folderFileSummary(storage.engine(), "docs");
    expect(summary).toMatchObject({ synced: 3, failed: 1 });
    const status = await quietly(() => runFolder({ sub: "status", sourceId: "docs", storage }));
    expect(status.value).toBe(0);
    const shown = JSON.parse(status.out).sources[0];
    expect(shown).toMatchObject({ source_id: "docs", status: "online" });
    expect(shown.files.failures[0]).toMatchObject({ path: "photo.png", code: "unsupported" });
  });

  // Value: protects=skip by stat and by hash; fails_when=a rescan rewrites unchanged files or retries an unsupported
  // one; why_new=new; seam=none
  it("skips unchanged files, a touched file with the same bytes, and a failure whose file did not change", async () => {
    const before = (await pageVersions(storage, "folders/docs/a-md")).length;
    utimesSync(join(tmp, "docs", "a.md"), new Date(), new Date(Date.now() + 5_000));
    const r = await sync("docs");
    expect(r).toMatchObject({ created: 0, updated: 0, unchanged: 3, failed: 0, failed_unchanged: 1, status: "ok" });
    expect((await pageVersions(storage, "folders/docs/a-md")).length).toBe(before);
  });

  // Value: protects=edits, renames with history and deletions; fails_when=an edit is missed, a rename loses
  // the page history or leaves the old page live, or a removed file keeps its page; why_new=new; seam=none
  it("updates an edited file, moves a renamed one with its history, and retires a removed one", async () => {
    writeFileSync(join(tmp, "docs", "a.md"), "# Alpha\n\nsecond note");
    expect(await sync("docs")).toMatchObject({ updated: 1 });
    expect(await live("folders/docs/a-md")).toBe("# Alpha\n\nsecond note");

    const versions = (await pageVersions(storage, "folders/docs/sub/b-txt")).length;
    renameSync(join(tmp, "docs", "sub", "b.txt"), join(tmp, "docs", "sub", "c.txt"));
    expect(await sync("docs")).toMatchObject({ renamed: 1, created: 0, retired: 0 });
    expect(await getPageExact(storage, "folders/docs/sub/b-txt")).toBeNull();
    const moved = await getPageExact(storage, "folders/docs/sub/c-txt");
    expect(moved?.markdown_body).toBe("bravo text");
    expect(moved?.compiled_truth.source_file).toMatchObject({ path: "sub/c.txt" });
    expect((await pageVersions(storage, "folders/docs/sub/c-txt")).length).toBeGreaterThan(versions);

    rmSync(join(tmp, "docs", "page.html"));
    expect(await sync("docs")).toMatchObject({ retired: 1 });
    expect(await deletedAt("folders/docs/page-html")).not.toBeNull();

    // A file put back brings its page back at the same slug.
    writeFileSync(join(tmp, "docs", "page.html"), "<p>Back again</p>");
    expect(await sync("docs")).toMatchObject({ retired: 0, failed: 0 });
    expect(await deletedAt("folders/docs/page-html")).toBeNull();
    expect(await live("folders/docs/page-html")).toBe("Back again");
    rmSync(join(tmp, "docs", "page.html"));
    expect(await sync("docs")).toMatchObject({ retired: 1 });
  });

  // Value: protects=an unplugged drive or unmounted share retires nothing; fails_when=a missing or emptied root
  // soft-deletes the folder's pages; why_new=new; seam=none
  it("marks a missing or empty root offline and retires nothing", async () => {
    const root = join(tmp, "docs");
    renameSync(root, join(tmp, "docs-unplugged"));
    const r = await sync("docs");
    expect(r.status).toBe("offline");
    expect(r.retired).toBe(0);
    expect((await getFolderSource(storage.engine(), "docs"))?.status).toBe("offline");
    expect(await live("folders/docs/a-md")).not.toBeNull();

    mkdirSync(root);
    expect((await sync("docs")).status).toBe("offline");
    expect(await live("folders/docs/a-md")).not.toBeNull();

    rmSync(root, { recursive: true });
    renameSync(join(tmp, "docs-unplugged"), root);
    expect(await sync("docs")).toMatchObject({ status: "ok", retired: 0, failed_unchanged: 1 });
    expect((await getFolderSource(storage.engine(), "docs"))?.status).toBe("online");
  });

  // Value: protects=the mass-delete guard; fails_when=a bulk removal retires pages without --allow-mass-delete;
  // why_new=new; seam=none
  it("holds a mass deletion until --allow-mass-delete", async () => {
    const files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`n${i}.md`, `note ${i}`]));
    const root = folder("bulk", files);
    await addFolderSource(storage.engine(), { root, id: "bulk" });
    expect(await sync("bulk")).toMatchObject({ created: 6 });
    for (const i of [0, 1, 2]) rmSync(join(root, `n${i}.md`));
    const held = await sync("bulk");
    expect(held).toMatchObject({ status: "partial", retired: 0, deletions_held: 3 });
    expect(held.errors[0]).toContain("mass_delete_refused");
    expect(await live("folders/bulk/n0-md")).toBe("note 0");

    const { value: code, out } = await quietly(() => runFolder({ sub: "sync", sourceId: "bulk", allowMassDelete: true, storage }));
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ ok: true, retired: 3 });
    expect(await deletedAt("folders/bulk/n0-md")).not.toBeNull();
  });

  // Value: protects=a folder page keeps the slug folder_files points at, so removing the file still retires it;
  // fails_when=a manual rename of a folder page goes through and the removed file's page stays live.
  it("refuses a manual rename of a folder page, so removing the file still retires it", async () => {
    const root = folder("renames", { "x.md": "x note", "y.md": "y note", "z.md": "z note" });
    await addFolderSource(storage.engine(), { root, id: "renames" });
    expect(await sync("renames")).toMatchObject({ created: 3 });
    const err = await renamePage(storage, "folders/renames/x-md", "notes/x-copy", { manual: true }).catch(e => e);
    expect(err).toBeInstanceOf(OperationError);
    expect((err as OperationError).code).toBe("importer_managed");

    rmSync(join(root, "x.md"));
    expect(await sync("renames")).toMatchObject({ retired: 1 });
    expect(await deletedAt("folders/renames/x-md")).not.toBeNull();
    expect(await getPageExact(storage, "notes/x-copy")).toBeNull();
  });

  // Value: protects=--include/--exclude; fails_when=a file outside the includes or under an exclude is synced;
  // why_new=new; seam=none
  it("takes only the included files outside the excludes", async () => {
    const root = folder("scoped", { "keep.md": "keep", "skip.txt": "skip", "drafts/wip.md": "wip", "deep/more.md": "more" });
    await addFolderSource(storage.engine(), { root, id: "scoped", include: ["*.md"], exclude: ["drafts"] });
    expect(await sync("scoped")).toMatchObject({ scanned: 2, created: 2 });
    expect(await live("folders/scoped/deep/more-md")).toBe("more");
    expect(await getPageExact(storage, "folders/scoped/skip-txt")).toBeNull();
    expect(await getPageExact(storage, "folders/scoped/drafts/wip-md")).toBeNull();
  });

  // Value: protects=a file refused as unsupported before the extractor read its format is read again although it
  // did not change, while a refusal under the current formats stands; fails_when=an old refusal keeps a now-readable
  // .doc out for good, or an unreadable file is parsed again on every scan; why_new=new; seam=none
  it("reads again a file refused as unsupported before the extractor read its format", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0, 0, 0, 0, 1, 2, 3, 0, 0, 0]);
    const doc = new Uint8Array(readFileSync(join(import.meta.dir, "fixtures", "documents", "quarterly.doc")));
    const root = folder("legacy", { "quarterly.doc": doc, "photo.png": png });
    await addFolderSource(storage.engine(), { root, id: "legacy" });
    // Both as an earlier release left them: refused as unsupported, with no revision named.
    for (const [rel, slug] of [["quarterly.doc", "folders/legacy/quarterly-doc"], ["photo.png", "folders/legacy/photo-png"]] as const) {
      const st = statSync(join(root, rel));
      await upsertFolderFile(storage.engine(), "legacy", {
        rel_path: rel, slug, size: st.size, mtime_ms: Math.trunc(st.mtimeMs), sha256: null,
        status: "failed", reason_code: "unsupported", reason: "not a supported document format", retryable: false,
      });
    }
    expect(await sync("legacy")).toMatchObject({ created: 1, failed: 1, failed_unchanged: 0 });
    expect(await live("folders/legacy/quarterly-doc")).toContain("Second page: hiring plan for the second office.");
    expect(await sync("legacy")).toMatchObject({ created: 0, unchanged: 1, failed: 0, failed_unchanged: 1 });
  });

  // Value: protects=sources add refusals; fails_when=a relative path, a missing directory or another kind's id is
  // accepted; why_new=new; seam=none
  it("refuses a relative or missing path and an id of another kind", async () => {
    await storage.engine().query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('mail', 'mailbox', 'mail/')`);
    const refusal = async (o: Parameters<typeof runSourcesAdd>[0]) => {
      const { value, out } = await quietly(() => runSourcesAdd({ ...o, storage }));
      expect(value).toBe(1);
      return JSON.parse(out).error as string;
    };
    expect(await refusal({ kind: "folder", path: "relative/dir" })).toContain("absolute");
    expect(await refusal({ kind: "folder", path: join(tmp, "nope") })).toContain("not an existing directory");
    expect(await refusal({ kind: "folder", path: tmp, id: "mail" })).toContain("kind 'mailbox'");
    expect(await refusal({ kind: "vault", path: tmp })).toContain("only --kind folder");
  });

  // Value: protects=the 202 down file; fails_when=it drops folder state under a live folder source or does not
  // round-trip; why_new=migration_down_files checks only that the file exists; seam=none
  it("migration 202 down refuses while a folder source exists, and round-trips once none does", async () => {
    const own = new Storage({ dbPath: join(tmp, "db-202") });
    await own.init();
    const e = own.engine();
    try {
      expect(Math.max(...discoverMigrations().map(m => m.id))).toBe(227);
      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      await revertMigration(e, 223);
      await revertMigration(e, 222);
      await revertMigration(e, 221);
      await revertMigration(e, 220);
      await revertMigration(e, 219);
      await revertMigration(e, 218);
      await revertMigration(e, 217);
      await revertMigration(e, 216);
      await revertMigration(e, 215);
      await revertMigration(e, 214);
      await revertMigration(e, 213);
      await revertMigration(e, 212);
      await revertMigration(e, 211);
      await revertMigration(e, 210);
      await revertMigration(e, 209);
      await revertMigration(e, 208);
      await revertMigration(e, 207);
      await revertMigration(e, 206);
      await revertMigration(e, 205);
      await revertMigration(e, 204);
      await revertMigration(e, 203);
      await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('usb', 'folder', 'folder:usb')`);
      await expect(revertMigration(e, 202)).rejects.toThrow("folder source exists");
      expect((await e.query(`SELECT 1 FROM folder_sources`)).rows).toEqual([]);
      await e.query(`DELETE FROM sources WHERE id = 'usb'`);
      await revertMigration(e, 202);
      await expect(e.query(`SELECT 1 FROM folder_sources`)).rejects.toThrow();
      await expect(e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('usb', 'folder', 'folder:usb')`)).rejects.toThrow();
      expect((await runMigrationsSwitched(e)).applied.map(m => m.id)).toEqual([202, 203, 204, 205, 206, 207, 208, 209, 210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227]);
    } finally {
      await own.close();
    }
  });
});
