/**
 * Owner-run version history pruning (core/page-version-prune.ts): the preview
 * counts what a keep rule deletes and keeps the versions other code reads;
 * the apply refuses a wrong plan hash or a missing export, writes every
 * deleted version to a 0600 export first, and records the prune for doctor;
 * restore from that export puts page_versions back row for row, and running
 * it twice inserts nothing twice.
 * Value: protects=saved page history against an unrecoverable prune; fails_when=a prune deletes without a verified
 * export, deletes a kept version (newest, a writer's last, atom or deleted page), or restore does not return the exact
 * rows or duplicates them; why_new=new owner command; seam=none
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storageEngines } from "./helpers/storage-engines.ts";
import { deletePage, PurgedContentError, putPage, renamePage } from "../src/core/pages.ts";
import { purgeDeletedPages } from "../src/core/pages-purge.ts";
import { checkPageVersionStorage } from "../src/core/doctor-storage.ts";
import { applyVersionPrune, planVersionPrune, PRUNE_LIMITS, restoreVersionPrune } from "../src/core/page-version-prune.ts";
import { runPageVersions } from "../src/commands/page-versions.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const allRows = async (e: Engine) => (await e.query<{ row: unknown }>(
  `SELECT to_jsonb(v) AS row FROM page_versions v ORDER BY v.slug COLLATE "C", v.version_n`)).rows.map((r) => r.row);
const count = async (e: Engine) => (await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM page_versions`)).rows[0]!.n;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`page version prune (${name})`, () => {
  let db: Awaited<ReturnType<typeof open>>;
  let e: Engine;
  let dir: string;
  beforeAll(async () => {
    db = await open();
    e = db.storage.engine();
    dir = mkdtempSync(join(tmpdir(), "memrain-prune-"));
    for (let i = 1; i <= 5; i++) await putPage(db.storage, { slug: "notes/a", markdown_body: `a${i}`, compiled_truth: { n: i } });
    await putPage(db.storage, { slug: "notes/b", markdown_body: "b1", written_by: "agent-x", written_by_principal: "client:x" });
    for (let i = 2; i <= 4; i++) await putPage(db.storage, { slug: "notes/b", markdown_body: `b${i}` });
    for (const slug of ["atoms/c", "notes/gone"]) for (let i = 1; i <= 4; i++) await putPage(db.storage, { slug, markdown_body: `${slug}${i}` });
    await e.query(`UPDATE pages SET type = 'atom' WHERE slug = 'atoms/c'`);
    await e.query(`UPDATE pages SET deleted_at = now() WHERE slug = 'notes/gone'`);
  });
  afterAll(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("previews counts and bytes and keeps the newest, each writer's last, atom and deleted pages", async () => {
    const plan = await planVersionPrune(e, { keep: 2 });
    expect(plan.rows.map((r) => `${r.slug}#${r.version_n}`)).toEqual(["notes/a#1", "notes/a#2", "notes/a#3", "notes/b#2"]);
    expect(plan.totals).toMatchObject({ pages: 2, versions: 4 });
    expect(plan.totals.bytes).toBeGreaterThan(0);
    expect(plan.pages.map((p) => p.slug).sort()).toEqual(["notes/a", "notes/b"]);
    expect((await planVersionPrune(e, { keep: 2, before: "2000-01-01" })).totals.versions).toBe(0);
    expect((await planVersionPrune(e, { before: "2999-01-01" })).totals.versions).toBe(6);
    await expect(planVersionPrune(e, {})).rejects.toThrow("keep rule");
    await expect(planVersionPrune(e, { keep: 0 })).rejects.toThrow("--keep");
  });

  it("refuses a plan over the per-apply ceiling, in the preview and the apply", async () => {
    const saved = { ...PRUNE_LIMITS };
    try {
      PRUNE_LIMITS.rows = 3;
      await expect(planVersionPrune(e, { keep: 2 })).rejects.toThrow("--keep");
      await expect(applyVersionPrune(e, { keep: 2, expect: "x", exportPath: join(dir, "big.jsonl") })).rejects.toThrow("at most 3 versions");
      Object.assign(PRUNE_LIMITS, saved, { bytes: 1 });
      await expect(planVersionPrune(e, { keep: 2 })).rejects.toThrow("bytes");
      // The ceiling counts each version as the export writes it (every column), not its body alone.
      Object.assign(PRUNE_LIMITS, saved);
      const body = (await planVersionPrune(e, { keep: 2 })).totals.bytes;
      Object.assign(PRUNE_LIMITS, saved, { bytes: body + 1 });
      await expect(planVersionPrune(e, { keep: 2 })).rejects.toThrow("bytes");
    } finally {
      Object.assign(PRUNE_LIMITS, saved);
    }
    expect((await planVersionPrune(e, { keep: 2 })).totals.versions).toBe(4);
  });

  it("refuses a wrong hash, a missing export or an existing export file, and deletes nothing", async () => {
    const plan = await planVersionPrune(e, { keep: 2 });
    const before = await count(e);
    await expect(applyVersionPrune(e, { keep: 2, expect: "0000000000000000", exportPath: join(dir, "x.jsonl") })).rejects.toThrow("not 0000000000000000");
    await expect(applyVersionPrune(e, { keep: 2, expect: plan.plan_hash })).rejects.toThrow("--export");
    const taken = join(dir, "taken.jsonl");
    writeFileSync(taken, "keep me");
    await expect(applyVersionPrune(e, { keep: 2, expect: plan.plan_hash, exportPath: taken })).rejects.toThrow("nothing was deleted");
    expect(readFileSync(taken, "utf8")).toBe("keep me");
    expect(await count(e)).toBe(before);
    expect(await runPageVersions({ sub: "prune", keep: 2, apply: true, expect: plan.plan_hash, storage: db.storage })).toBe(1);
    expect(await count(e)).toBe(before);
  });

  it("exports then deletes, doctor reports it, and restore returns the exact rows once", async () => {
    const snapshot = await allRows(e);
    expect((await checkPageVersionStorage(e)).detail).toContain("no versions pruned");
    const plan = await planVersionPrune(e, { keep: 2 });
    const file = join(dir, "prune.jsonl");
    const r = await applyVersionPrune(e, { keep: 2, expect: plan.plan_hash, exportPath: file });
    expect(r).toMatchObject({ deleted: 4, export_path: file });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await count(e)).toBe(snapshot.length - 4);
    expect((await checkPageVersionStorage(e)).detail).toContain("4 version(s) pruned by the owner in 1 run(s)");

    // Only an export this database's prune recorded restores.
    const sha = (await e.query<{ s: string }>(`SELECT export_sha256 AS s FROM page_version_prunes`)).rows[0]!.s;
    await e.query(`UPDATE page_version_prunes SET export_sha256 = $1`, ["c".repeat(64)]);
    await expect(restoreVersionPrune(e, file)).rejects.toThrow("not an export a prune of this database recorded");
    await e.query(`UPDATE page_version_prunes SET export_sha256 = $1`, [sha]);
    expect((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM page_version_pruned_hashes`)).rows[0]!.n).toBe(4);

    const restored = await restoreVersionPrune(e, file);
    expect(restored).toEqual({ rows: 4, inserted: 4, already_present: 0, skipped: [], conflicts: [] });
    expect((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM page_version_pruned_hashes`)).rows[0]!.n).toBe(0);
    expect(await allRows(e)).toEqual(snapshot);
    expect(await restoreVersionPrune(e, file)).toEqual({ rows: 4, inserted: 0, already_present: 4, skipped: [], conflicts: [] });
    expect(await allRows(e)).toEqual(snapshot);

    const tampered = join(dir, "tampered.jsonl");
    writeFileSync(tampered, readFileSync(file, "utf8").replace("a1", "zz"));
    await expect(restoreVersionPrune(e, tampered)).rejects.toThrow("checksum");

    // A page purged since the prune is not brought back through its history.
    await e.query(`DELETE FROM pages WHERE slug = 'notes/b'`);
    const again = await restoreVersionPrune(e, file);
    expect(again.skipped).toEqual([{ slug: "notes/b", version_n: 2, reason: "page_missing" }]);
  });

  describe("safety", () => {
    let n = 0;
    // Five versions of one page, so --keep 2 prunes v1..v3.
    const fivePage = async (slug: string) => {
      for (let i = 1; i <= 5; i++) await putPage(db.storage, { slug, markdown_body: `${slug} text ${i}\n` });
    };
    const prune = async (keep = 2) => {
      const plan = await planVersionPrune(e, { keep });
      const file = join(dir, `safety-${n++}.jsonl`);
      await applyVersionPrune(e, { keep, expect: plan.plan_hash, exportPath: file });
      return file;
    };
    const purge = async (slug: string) => {
      await deletePage(db.storage, slug);
      await e.query(`UPDATE pages SET deleted_at = now() - interval '1000 hours' WHERE slug = $1`, [slug]);
      return purgeDeletedPages(e, undefined, undefined, { slugs: [slug], tombstone: true });
    };
    beforeAll(async () => {
      // Leave only what each test makes: the earlier tests' pages are planned no more.
      await e.query(`UPDATE pages SET deleted_at = now() WHERE deleted_at IS NULL`);
    });

    it("binds the plan hash to every row's content, not just its number and hash", async () => {
      await fivePage("safe/bind");
      const plan = await planVersionPrune(e, { keep: 2 });
      await e.query(`UPDATE page_versions SET change_reason = 'rewritten since the preview' WHERE slug = 'safe/bind' AND version_n = 1`);
      await expect(applyVersionPrune(e, { keep: 2, expect: plan.plan_hash, exportPath: join(dir, "bind.jsonl") })).rejects.toThrow("not " + plan.plan_hash);
      await prune();
    });

    it("a purge after a prune still tombstones the pruned bodies, also after a rename", async () => {
      await fivePage("safe/purge");
      await prune();
      expect((await renamePage(db.storage, "safe/purge", "safe/purged")).renamed).toBe(true);
      expect((await purge("safe/purged")).count).toBe(1);
      await expect(putPage(db.storage, { slug: "safe/again", markdown_body: "safe/purge text 1\n" })).rejects.toBeInstanceOf(PurgedContentError);
    });

    it("restore skips tombstoned content and versions holding a credential, and reports a conflicting row", async () => {
      await fivePage("safe/restore");
      const aws = ["AK", "IA", "Q3EXAMPLE7WXYZ12"].join("");
      await e.query(`UPDATE page_versions SET body_snapshot = $1 WHERE slug = 'safe/restore' AND version_n = 2`, [`key ${aws}\n`]);
      const file = await prune();
      // v1's text purged with tombstone from another page of the source after the export.
      await putPage(db.storage, { slug: "safe/copy", markdown_body: "safe/restore text 1\n" });
      expect((await purge("safe/copy")).count).toBe(1);
      // v3's number is taken by a different row.
      await e.query(`INSERT INTO page_versions (slug, version_n, hash_new, body_snapshot, compiled_truth_snapshot)
                     VALUES ('safe/restore', 3, 'other', 'other text', '{}')`);
      const r = await restoreVersionPrune(e, file);
      expect(r).toMatchObject({ inserted: 0, already_present: 0 });
      expect(r.skipped).toEqual([
        { slug: "safe/restore", version_n: 1, reason: "tombstoned" },
        { slug: "safe/restore", version_n: 2, reason: "secret" },
      ]);
      expect(r.conflicts).toEqual([{ slug: "safe/restore", version_n: 3 }]);
      expect((await e.query<{ b: string }>(`SELECT body_snapshot AS b FROM page_versions WHERE slug = 'safe/restore' AND version_n = 3`)).rows[0]!.b).toBe("other text");
      expect(await runPageVersions({ sub: "restore", from: file, storage: db.storage })).toBe(1);
    });

    it("restore skips a version whose change reason holds a credential", async () => {
      await fivePage("safe/reason");
      const aws = ["AK", "IA", "Q3EXAMPLE7WXYZ34"].join("");
      await e.query(`UPDATE page_versions SET change_reason = $1 WHERE slug = 'safe/reason' AND version_n = 2`, [`rotated ${aws}`]);
      const file = await prune();
      const r = await restoreVersionPrune(e, file);
      expect(r.skipped).toContainEqual({ slug: "safe/reason", version_n: 2, reason: "secret" });
      expect((await e.query(`SELECT 1 FROM page_versions WHERE slug = 'safe/reason' AND version_n = 2`)).rows).toHaveLength(0);
    });
  });
});
