/**
 * Folder sources end to end on PGLite: a temp directory mirrored into pages,
 * then edited, renamed, emptied, unplugged and pruned, with the CLI's add and
 * status on top. The push client is covered in folder_push.test.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { splitOwnText } from "../src/core/own-text.ts";
import { outsideTables } from "../src/core/fence-carry.ts";
import { runMigrationsSwitched } from "./helpers/collections.ts";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { appendPage, deletePage, getPageExact, pageVersions, putPage, renamePage, restorePage, revertPage } from "../src/core/pages.ts";
import { mirrorPage, pageSourcePath } from "../src/core/page-index.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { OperationError } from "../src/core/operation-error.ts";
import { applyVersionPrune, planVersionPrune } from "../src/core/page-version-prune.ts";
import { assertImportFits, lastImport } from "../src/core/cut-text.ts";
import { getSource } from "../src/core/sources.ts";
import { addFolderSource, folderFileSummary, getFolderSource, upsertFolderFile } from "../src/core/folder-source.ts";
import { EXTRACT_FORMATS_REVISION } from "../src/core/file-extract.ts";
import { folderMassDelete, syncFolderSource } from "../src/core/folder-sync.ts";
import { forgetKinds } from "../src/core/kinds.ts";
import { folderSlug, isExcluded, isIncluded } from "../src/core/folder-files.ts";
import { runFolder, runSourcesAdd } from "../src/commands/folder.ts";
import { revertMigration } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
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
  it("gives a file the added kind of its folder, and any other file stays a note", async () => {
    const engine = storage.engine();
    const root = folder("kinds", { "contracts/a.md": "# A\n\nText.", "people/b.md": "# B\n\nText." });
    const id = "kinds";
    await addFolderSource(engine, { root, id });
    await engine.query(`INSERT INTO page_kinds (name, label_one, label_many, nature, folders) VALUES ('contract', 'Contract', 'Contracts', 'page', ARRAY[$1])`, [folderSlug(id, "contracts/a.md").replace(/\/a$/, "")]);
    forgetKinds(engine);
    await sync(id);
    const types = await engine.query("SELECT slug, type FROM pages WHERE source_id = $1 ORDER BY slug", [id]);
    await engine.query("DELETE FROM page_kinds");
    forgetKinds(engine);
    expect(types.rows.map(r => (r as { type: string }).type)).toEqual(["contract", "note"]);
  });

  // Value: protects=only a move the owner saw changes the kind of a stored page; fails_when=every import gives the kind again;
  // why_new=an edited file took the kind with moves off, or lost it with the kind; seam=none
  it("leaves a stored page the kind it has when its file changes, whatever the kinds are by then", async () => {
    const engine = storage.engine();
    const root = folder("kept", { "contracts/a.md": "# A\n\nText." });
    const id = "kept";
    await addFolderSource(engine, { root, id });
    await sync(id);
    const typeAfterEdit = async (text: string) => {
      forgetKinds(engine);
      writeFileSync(join(root, "contracts/a.md"), text);
      expect((await sync(id)).updated).toBe(1);
      return (await engine.query<{ type: string }>("SELECT type FROM pages WHERE source_id = $1", [id])).rows.map(r => r.type);
    };
    await engine.query(`INSERT INTO page_kinds (name, label_one, label_many, nature, folders) VALUES ('contract', 'Contract', 'Contracts', 'page', ARRAY[$1])`, [folderSlug(id, "contracts/a.md").replace(/\/a$/, "")]);
    expect(await typeAfterEdit("# A\n\nSecond text.")).toEqual(["note"]);
    await engine.query("UPDATE pages SET type = 'contract' WHERE source_id = $1", [id]);
    await engine.query("DELETE FROM page_kinds");
    expect(await typeAfterEdit("# A\n\nThird text, longer.")).toEqual(["contract"]);
  });

  it("skips unchanged files, a touched file with the same bytes, and a failure whose file did not change", async () => {
    const before = (await pageVersions(storage, "folders/docs/a-md")).length;
    utimesSync(join(tmp, "docs", "a.md"), new Date(), new Date(Date.now() + 5_000));
    const r = await sync("docs");
    expect(r).toMatchObject({ created: 0, updated: 0, unchanged: 3, failed: 0, failed_unchanged: 1, status: "ok" });
    expect((await pageVersions(storage, "folders/docs/a-md")).length).toBe(before);
  });

  // Value: protects=the cost of an update that reads files better: a stored file is written, and embedded, only once it changes; fails_when=the
  // change check takes what the reader makes of a file, or the revision that reads refused files again is raised for it; why_new=new; seam=none
  it("leaves the text an older release read from a file until the file changes", async () => {
    // "Привет" in the Windows code page, and what it was read as before.
    const bytes = [0xCF, 0xF0, 0xE8, 0xE2, 0xE5, 0xF2];
    const root = folder("older", { "a.txt": new Uint8Array(bytes) });
    await quietly(() => runSourcesAdd({ kind: "folder", path: root, id: "older", storage }));
    await sync("older");
    const slug = "folders/older/a-txt";
    await storage.engine().query(`UPDATE pages SET markdown_body = '??????' WHERE slug = $1`, [slug]);
    const before = (await pageVersions(storage, slug)).length;
    expect(await sync("older")).toMatchObject({ updated: 0, unchanged: 1 });
    utimesSync(join(root, "a.txt"), new Date(), new Date(Date.now() + 5_000));
    expect(await sync("older")).toMatchObject({ updated: 0, unchanged: 1 });
    expect(await live(slug)).toBe("??????");
    expect((await pageVersions(storage, slug)).length).toBe(before);
    expect(EXTRACT_FORMATS_REVISION).toBe(2);

    writeFileSync(join(root, "a.txt"), new Uint8Array([...bytes, 0x21]));
    expect(await sync("older")).toMatchObject({ updated: 1 });
    expect(await live(slug)).toBe("Привет!");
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

    // A scan that could not look everywhere, or found no folder at all, settles nothing: the three still wait.
    const waiting = async () => (await getFolderSource(storage.engine(), "bulk"))?.last_result?.["deletions_held"];
    mkdirSync(join(root, "closed"));
    chmodSync(join(root, "closed"), 0o000);
    try {
      expect(await sync("bulk")).toMatchObject({ status: "partial", retired: 0, deletions_held: 3 });
      expect(await waiting()).toBe(3);
    } finally { chmodSync(join(root, "closed"), 0o755); }
    renameSync(root, `${root}-unplugged`);
    expect((await sync("bulk")).status).toBe("offline");
    expect(await waiting()).toBe(3);
    renameSync(`${root}-unplugged`, root);

    const { value: code, out } = await quietly(() => runFolder({ sub: "sync", sourceId: "bulk", allowMassDelete: true, storage }));
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ ok: true, retired: 3 });
    expect(await waiting()).toBe(0);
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

  // Value: protects=the page of a file that grew past the limit; fails_when=its first part replaces the whole text, a cut
  // page does not say so, or the file stays refused once the limit is raised; seam=none
  it("keeps a complete page when the file is cut at the limit, and reads it again once the limit is raised", async () => {
    const root = folder("long", { "grew.txt": "complete text", "new.txt": `[Source: x] ${"n".repeat(100)}` });
    await addFolderSource(storage.engine(), { root, id: "long" });
    const before = process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS;
    process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = "40";
    try {
      expect(await sync("long")).toMatchObject({ created: 2, failed: 0 });
      const cut = await getPageExact(storage, "folders/long/new-txt");
      expect(cut?.markdown_body).toEndWith("nnn\n\n_Only part of this file's text is stored: it is longer than the extraction cap._");
      expect(cut?.compiled_truth.truncated).toBe(true);

      writeFileSync(join(root, "grew.txt"), "c".repeat(100));
      // The same first part of a longer file: the page has it already.
      writeFileSync(join(root, "new.txt"), `[Source: x] ${"n".repeat(120)}`);
      const r = await sync("long");
      expect(r).toMatchObject({ failed: 1, unchanged: 1, updated: 0 });
      expect(r.failures[0]).toMatchObject({ path: "grew.txt", code: "page_shrink_refused", reason: expect.stringMatching(/longer than the limit.*MEMRAIN_FILE_EXTRACT_MAX_CHARS/) });
      expect(await live("folders/long/grew-txt")).toBe("complete text");
      expect(await sync("long")).toMatchObject({ failed: 0, failed_unchanged: 1 });

      process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = "400";
      expect(await sync("long")).toMatchObject({ updated: 2, failed: 0 });
      expect(await live("folders/long/grew-txt")).toBe("c".repeat(100));
      expect(await live("folders/long/new-txt")).toEndWith("n".repeat(120));
    } finally {
      if (before === undefined) delete process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS; else process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = before;
    }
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
      await revertLaterThan(e, 202);
      await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('usb', 'folder', 'folder:usb')`);
      await expect(revertMigration(e, 202)).rejects.toThrow("folder source exists");
      expect((await e.query(`SELECT 1 FROM folder_sources`)).rows).toEqual([]);
      await e.query(`DELETE FROM sources WHERE id = 'usb'`);
      await revertMigration(e, 202);
      await expect(e.query(`SELECT 1 FROM folder_sources`)).rejects.toThrow();
      await expect(e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('usb', 'folder', 'folder:usb')`)).rejects.toThrow();
      expect((await runMigrationsSwitched(e)).applied.map(m => m.id)).toEqual(migrationIdsFrom(202));
    } finally {
      await own.close();
    }
  });
});

for (const engine of storageEngines(process.env["MEMRAIN_TEST_POSTGRES_URL"])) describe(`a page filled from the first part of a file (${engine.name})`, () => {
  const LIMITS = ["MEMRAIN_FILE_EXTRACT_MAX_CHARS", "MEMRAIN_FILE_EXTRACT_MAX_ROWS"] as const;
  const before = LIMITS.map((k) => process.env[k]);
  const chars = (n: number) => { process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = String(n); };
  const text = `${"abc def ".repeat(24)}tail`;
  const TAKES = "## Takes\n\n<!--- memrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n|---|-------|------|-----|--------|-------|--------|\n| 1 | It will rain | take | owner | 0.5 |  |  |\n<!--- memrain:takes:end -->";
  let db: Awaited<ReturnType<typeof engine.open>>;
  beforeAll(async () => { db = await engine.open(); }, 60_000);
  afterAll(async () => { await db.close(); });
  afterEach(() => { LIMITS.forEach((k, i) => { if (before[i] === undefined) delete process.env[k]; else process.env[k] = before[i]; }); });

  const run = (id: string) => syncFolderSource(db.storage, id, { embedFn });
  const page = async (id: string) => (await getPageExact(db.storage, `folders/${id}/memo-txt`))!;
  const versions = async (id: string) => (await pageVersions(db.storage, `folders/${id}/memo-txt`)).length;
  /** A folder with one file, its first 40 characters stored. */
  async function partly(id: string): Promise<{ file: string; slug: string }> {
    const root = folder(`${id}-${engine.name}`, { "memo.txt": text });
    await addFolderSource(db.storage.engine(), { root, id });
    chars(40);
    expect(await run(id)).toMatchObject({ created: 1, failed: 0 });
    expect((await page(id)).compiled_truth.truncated).toBe(true);
    return { file: join(root, "memo.txt"), slug: `folders/${id}/memo-txt` };
  }

  /** Somebody's words in place of the file's. A note below the file's text is no such edit: every import carries it along (own_text.test.ts). */
  const correct = async (slug: string, id: string, to = "My handwritten correction") => {
    const p = (await getPageExact(db.storage, slug))!;
    return putPage(db.storage, { slug, type: "note", title: p.title!, source_id: id, written_by: "owner", compiled_truth: p.compiled_truth, markdown_body: p.markdown_body.replace("abc def", to) });
  };

  // Value: protects=what a person or an app wrote on such a page; fails_when=a longer part or the whole file is written
  // over it, or the file is passed over without a word; seam=none
  for (const [kind, edit] of Object.entries({
    text: (slug: string, id: string) => correct(slug, id),
    title: async (slug: string, id: string) => putPage(db.storage, { slug, type: "note", title: "My own title", source_id: id, written_by: "owner", compiled_truth: (await page(id)).compiled_truth }),
    property: async (slug: string, id: string) => putPage(db.storage, { slug, type: "note", title: "memo.txt", source_id: id, written_by: "some-app", compiled_truth: { ...(await page(id)).compiled_truth, status: "checked" } }),
  })) it(`keeps an edited ${kind} through every later import, and says which file was held back`, async () => {
    const id = `edit-${kind}`;
    const { file, slug } = await partly(id);
    await edit(slug, id);
    const edited = await page(id);
    const kept = { markdown_body: edited.markdown_body, title: edited.title, compiled_truth: edited.compiled_truth };

    chars(100);
    writeFileSync(file, `${text} and more`);
    const cut = await run(id);
    expect(cut).toMatchObject({ failed: 1, updated: 0, failures: [{ path: "memo.txt", code: "page_edited", reason: expect.stringMatching(/was changed.*delete the page and import again/) }] });
    expect(await page(id)).toMatchObject(kept);
    chars(400);
    writeFileSync(file, `${text} and still more`);
    expect(await run(id)).toMatchObject({ failed: 1, updated: 0 });
    expect(await page(id)).toMatchObject(kept);
    expect(await run(id)).toMatchObject({ failed: 0, failed_unchanged: 1, updated: 0 });
    expect((await folderFileSummary(db.storage.engine(), id)).failures).toMatchObject([{ path: "memo.txt", code: "page_edited" }]);

    // The page deleted, as the message says, or the edit taken back: the file's text is taken, though the file did not change.
    if (kind === "property") await revertPage(db.storage, slug, 1, "owner", id);
    else await deletePage(db.storage, slug, "owner", id);
    expect(await run(id)).toMatchObject({ failed: 0, failed_unchanged: 0 });
    expect(await page(id)).toMatchObject({ markdown_body: `${text} and still more`, title: "memo.txt" });
  }, 60_000);

  it("keeps the edit when the file is renamed", async () => {
    const { file, slug } = await partly("edit-moved");
    await correct(slug, "edit-moved");
    renameSync(file, file.replace("memo.txt", "memo-2.txt"));
    // The renamed file holds nothing the page did not get, so there is nothing to report either.
    expect(await run("edit-moved")).toMatchObject({ failed: 0, renamed: 1 });
    expect((await getPageExact(db.storage, "folders/edit-moved/memo-2-txt"))?.markdown_body).toContain("My handwritten correction");
  }, 60_000);

  const moved = async (id: string) => (await getPageExact(db.storage, `folders/${id}/memo-2-txt`))!;
  /** Remove the versions of a page a prune took, the way it leaves them. */
  async function lose(slug: string, versions: number[]): Promise<void> {
    const e = db.storage.engine();
    const { rows } = await e.query<{ id: string }>(
      `INSERT INTO page_version_prunes (pages, versions, bytes, plan_hash, export_file, export_sha256) VALUES (1, 1, 1, 'x', 'x', repeat('0', 64)) RETURNING id::text AS id`);
    await e.query(
      `INSERT INTO page_version_pruned_hashes (slug, content_hash, written_at, version_n, prune_id)
       SELECT slug, hash_new, written_at, version_n, $3::bigint FROM page_versions WHERE slug = $1 AND version_n = ANY($2::int[])`, [slug, versions, rows[0]!.id]);
    await e.query(`DELETE FROM page_versions WHERE slug = $1 AND version_n = ANY($2::int[])`, [slug, versions]);
  }

  // Value: protects=an edit on a page whose file was moved, after the owner pruned its history; fails_when=the prune takes the
  // imported version, because the rename is the newest one the import wrote, and the file is then written over the edit.
  it("keeps the edit after the file was renamed and the page's history pruned", async () => {
    const id = "edit-pruned";
    const { file, slug } = await partly(id);
    await correct(slug, id, "one correction");
    await correct(slug, id);
    renameSync(file, file.replace("memo.txt", "memo-2.txt"));
    expect(await run(id)).toMatchObject({ failed: 0, renamed: 1 });
    const e = db.storage.engine();
    const plan = await planVersionPrune(e, { keep: 1 });
    // Only the first of the two edits goes.
    expect(plan.rows.filter((r) => r.slug.startsWith(`folders/${id}/`)).map((r) => r.version_n)).toEqual([2]);
    await applyVersionPrune(e, { keep: 1, expect: plan.plan_hash, exportPath: join(tmp, `export-${engine.name}.jsonl`) });
    chars(400);
    expect(await run(id)).toMatchObject({ failed: 1, updated: 0, failures: [{ code: "page_edited" }] });
    expect((await moved(id)).markdown_body).toContain("My handwritten correction");
  }, 60_000);

  // Value: protects=an edit whose own version was pruned, because the same person deleted and restored the page after it;
  // fails_when=the version left by the restore is not taken as a sign, and the file is written over the edit.
  for (const renamed of [false, true]) it(`keeps an edit of which a prune left only the restore${renamed ? ", also after a rename" : ""}`, async () => {
    const id = `edit-restored-${renamed}`;
    const { file, slug } = await partly(id);
    for (const n of ["one", "two"]) await correct(slug, id, `correction ${n}`);
    await deletePage(db.storage, slug, "owner", id);
    await restorePage(db.storage, slug, "owner", id);
    if (renamed) renameSync(file, file.replace("memo.txt", "memo-2.txt"));
    await run(id);
    const now = renamed ? `folders/${id}/memo-2-txt` : slug;
    await lose(now, [2, 3, 4]);
    chars(400);
    expect(await run(id)).toMatchObject({ updated: 0 });
    expect((await getPageExact(db.storage, now))?.markdown_body).toContain("correction two");
  }, 60_000);

  // Value: protects=a note saved where the page of a moved or removed file was, and its place in search; fails_when=search
  // is cleared after the page is gone, outside its lock; why_new=nobody wrote there during a sync; seam=engine.transaction
  for (const what of ["moved", "removed"] as const) it(`keeps a note in search that was saved where the page of a ${what} file was`, async () => {
    const id = `left-${what}`;
    const { file, slug } = await partly(id);
    if (what === "moved") renameSync(file, file.replace("memo.txt", "memo-2.txt"));
    else {
      writeFileSync(file.replace("memo.txt", "other.txt"), "stays");
      rmSync(file);
    }
    const e = db.storage.engine();
    const transaction = e.transaction.bind(e);
    let saved = false;
    const spy = spyOn(e, "transaction").mockImplementation((async (fn: Parameters<typeof e.transaction>[0]) => {
      const done = await transaction(fn);
      if (!saved && (await getPageExact(db.storage, slug)) === null) {
        saved = true;
        // The address of a moved page redirects, so a page is written there only by a rename.
        const at = what === "moved" ? `notes/${id}` : slug;
        const put = await putPage(db.storage, { slug: at, markdown_body: "a new note", written_by: "person", source_id: id });
        if (what === "moved") expect((await renamePage(db.storage, at, slug, { source_id: id, written_by: "person" })).renamed).toBe(true);
        await mirrorPage(db.storage, { slug, title: null, markdown_body: "a new note", content_hash: put.content_hash, source_id: id }, { remote: false, embedFn });
      }
      return done;
    }) as typeof e.transaction);
    try { await syncFolderSource(db.storage, id, { embedFn, allowMassDelete: true }); } finally { spy.mockRestore(); }
    expect(saved).toBe(true);
    expect((await getPageExact(db.storage, slug))?.markdown_body).toBe("a new note");
    const found = await e.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM chunks c JOIN documents d ON d.id = c.document_id WHERE d.source_path = $1`, [pageSourcePath(slug, id)]);
    expect(found.rows[0]!.n).toBe(1);
  }, 60_000);

  // Value: protects=both an edit and a page nobody touched, where an earlier prune took the imported version already;
  // fails_when=the edit is written over, or a page that only lost its history is never updated again.
  for (const [what, held] of [["an edit", true], ["an edit behind a deletion and a restore", true], ["nothing", false], ["Memrain's own table", false], ["an edit an import replaced later", false], ["an edit of a whole file", false]] as const) {
    it(`takes ${what} on a page whose imported version is gone as ${held ? "a reason to hold the file" : "no reason to hold it"}`, async () => {
      const id = `lost-${what.replace(/[^a-z]+/gi, "-").toLowerCase()}`;
      const { file, slug } = await partly(id);
      const edit = () => correct(slug, id);
      const gone = [1];
      if (what.startsWith("an edit") && held) await edit();
      if (what === "an edit behind a deletion and a restore") {
        await deletePage(db.storage, slug, "owner", id);
        await restorePage(db.storage, slug, "owner", id);
        gone.push(2, 3);
      }
      if (what === "Memrain's own table") await appendPage(db.storage, { slug, content: TAKES, source_id: id, written_by: "takes_add" });
      if (what === "an edit an import replaced later") {
        await edit();
        await revertPage(db.storage, slug, 1, "owner", id);
        chars(80);
        expect(await run(id)).toMatchObject({ updated: 1 });
        gone.push(2, 4);
      }
      if (what === "an edit of a whole file") {
        chars(400);
        expect(await run(id)).toMatchObject({ updated: 1 });
        await edit();
        gone.push(2);
      }
      renameSync(file, file.replace("memo.txt", "memo-2.txt"));
      await run(id);
      await lose(`folders/${id}/memo-2-txt`, gone);
      chars(400);
      writeFileSync(file.replace("memo.txt", "memo-2.txt"), `${text} and more`);
      expect(await run(id)).toMatchObject(held ? { failed: 1, updated: 0, failures: [{ code: "page_edited" }] } : { failed: 0, updated: 1 });
      const { rest, notes } = splitOwnText((await moved(id)).markdown_body);
      if (held) expect(rest).toContain("My handwritten correction");
      else {
        expect(outsideTables(rest)?.trimEnd()).toBe(`${text} and more`);
        // With the imported versions gone, nothing tells a correction from the file's own earlier words.
        expect(notes).toBe("");
      }
      if (held) {
        await deletePage(db.storage, `folders/${id}/memo-2-txt`, "owner", id);
        expect(await run(id)).toMatchObject({ failed: 0, failed_unchanged: 0 });
        expect((await moved(id)).markdown_body).toBe(`${text} and more`);
      }
    }, 60_000);
  }

  // Value: protects=pages of files sent whole keep following their file; fails_when=pruned edits make one look like a
  // page whose import is unknown, and it is held for good.
  it("does not hold a page whose file was sent whole, whatever was pruned after it", async () => {
    const slug = "folders/whole/sent-txt";
    await putPage(db.storage, { slug, type: "note", markdown_body: "all of it", compiled_truth: { truncated: false }, source_id: "default", written_by: "webhook:laptop" });
    for (const n of [1, 2]) await putPage(db.storage, { slug, type: "note", markdown_body: `all of it, edit ${n}`, compiled_truth: { truncated: false }, source_id: "default", written_by: "owner" });
    await lose(slug, [2]);
    expect(await lastImport(db.storage.engine(), slug)).toMatchObject({ cut: false, edited: true });
    await assertImportFits(db.storage.engine(), slug, { text: "all of it, changed", cut: false });
  }, 60_000);

  // Value: protects=a raised limit takes effect on files that did not change; fails_when=they are passed over, or read again at every run.
  it("reads the file again once when a limit is raised, and writes only when there is more text", async () => {
    const { file } = await partly("raised");
    const first = await versions("raised");
    process.env.MEMRAIN_FILE_EXTRACT_MAX_ROWS = "60000";
    expect(await run("raised")).toMatchObject({ unchanged: 1, updated: 0, failed: 0 });
    expect(await versions("raised")).toBe(first);
    // Unreadable from here on: a run that opened the file would fail.
    chmodSync(file, 0o000);
    try { expect(await run("raised")).toMatchObject({ unchanged: 1, failed: 0 }); } finally { chmodSync(file, 0o600); }
    chars(400);
    expect(await run("raised")).toMatchObject({ updated: 1, failed: 0 });
    expect((await page("raised")).markdown_body).toBe(text);
    expect((await page("raised")).compiled_truth.truncated).toBe(false);
    chars(800);
    chmodSync(file, 0o000);
    try { expect(await run("raised")).toMatchObject({ unchanged: 1, failed: 0 }); } finally { chmodSync(file, 0o600); }
    expect(await versions("raised")).toBe(first + 1);
  }, 60_000);
});
