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
import { deletePage, getPage, PurgedContentError, putPage, renamePage, restorePage } from "../src/core/pages.ts";
import { purgeDeletedPages } from "../src/core/pages-purge.ts";
import { checkPageVersionStorage } from "../src/core/doctor-storage.ts";
import { applyVersionPrune, planVersionPrune, PRUNE_LIMITS, restoreVersionPrune } from "../src/core/page-version-prune.ts";
import { parseFactsFence, renderFactsFence } from "../src/core/facts-fence.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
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

  it("keeps the version the capture sent last left on a page", async () => {
    try {
      await e.query(`UPDATE page_versions SET capture_accepted_at = '2026-01-02T03:04:05Z', capture_id = 'ingest:' || version_n WHERE slug = 'notes/a' AND version_n <= 2`);
      expect((await planVersionPrune(e, { keep: 2 })).rows.map((r) => `${r.slug}#${r.version_n}`)).toEqual(["notes/a#1", "notes/a#3", "notes/b#2"]);
    } finally {
      await e.query(`UPDATE page_versions SET capture_accepted_at = NULL, capture_id = NULL`);
    }
  });

  // Value: protects=what the last import of an earlier release stored, by which an edit is told; fails_when=an import that does not say
  // whether its text is whole counts as whole; why_new=only an import that said "cut" was kept.
  it("keeps the last import unless it said that its text is whole", async () => {
    for (const [name, truth] of [["silent", {}], ["empty", { truncated: null }], ["cut", { truncated: true }], ["whole", { truncated: false }]] as const) {
      const slug = `files/${name}`;
      await putPage(db.storage, { slug, markdown_body: "first import", written_by: "folder:docs", compiled_truth: truth });
      await putPage(db.storage, { slug, markdown_body: "last import", written_by: "folder:docs", compiled_truth: truth });
      await renamePage(db.storage, slug, `${slug}-moved`, { source_id: "default", written_by: "folder:docs" });
      await putPage(db.storage, { slug: `${slug}-moved`, markdown_body: "edited" });
    }
    try {
      const plan = await planVersionPrune(e, { keep: 1 });
      const pruned = (name: string) => plan.rows.filter((r) => r.slug === `files/${name}-moved`).map((r) => r.version_n);
      for (const name of ["silent", "empty", "cut"]) expect([name, pruned(name)]).toEqual([name, [1]]);
      expect(pruned("whole")).toEqual([1, 2]);
    } finally {
      await e.query(`DELETE FROM pages WHERE slug LIKE 'files/%'`);
      await e.query(`DELETE FROM page_versions WHERE slug LIKE 'files/%'`);
    }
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

  it("may wait longer than the idle limit while the export file is written", async () => {
    const plan = await planVersionPrune(e, { keep: 2 });
    const taken = join(dir, "slow.jsonl");
    writeFileSync(taken, "keep me");
    let allowed = "";
    const forward = (on: Engine, own: Partial<Engine>): Engine => new Proxy(on, {
      get: (t, k) => {
        const v: unknown = Reflect.get(own, k) ?? Reflect.get(t, k);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const watched = forward(e, {
      transaction: (fn) => e.transaction((tx) => fn(forward(tx, {
        query: async <T>(sql: string, params?: unknown[]) => {
          const r = await tx.query<T>(sql, params);
          if (sql.includes("FOR UPDATE OF v")) allowed = (await tx.query<{ s: string }>(`SELECT current_setting('idle_in_transaction_session_timeout') AS s`)).rows[0]!.s;
          return r;
        },
      }))),
    });
    await expect(applyVersionPrune(watched, { keep: 2, expect: plan.plan_hash, exportPath: taken })).rejects.toThrow("nothing was deleted");
    expect(allowed).toBe("10min");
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

    // Value: protects=who wrote a facts row (core/fence-guard.ts) outlives a prune; fails_when=an assistant's own row on
    // a page it wrote anew is held as the owner's, or an owner's row can be changed because the version that proves it went.
    describe("row authors", () => {
      const [BOT, OTHER] = ["client:bot", "client:other"];
      const table = (claim: string, prose = "") => `# Page\n${prose}\n## Facts\n\n${renderFactsFence([{ rowNum: 1, claim, confidence: 1, kind: "fact", active: true }])}\n`;
      const put = (slug: string, body: string, by?: string, more: { outsideText?: true; written_by?: string } = {}) =>
        putPage(db.storage, { slug, markdown_body: body, ...(by ? { written_by_principal: by } : {}), ...more });
      const remove = (slug: string, by: string) => deletePage(db.storage, slug, undefined, undefined, { writtenByPrincipal: by });
      const claims = async (slug: string) => parseFactsFence((await getPage(db.storage, slug))!.markdown_body).map((f) => f.claim);
      const versions = async (slug: string) => (await e.query<{ n: number }>(`SELECT version_n AS n FROM page_versions WHERE slug = $1 ORDER BY 1`, [slug])).rows.map((r) => Number(r.n));

      it("a page an assistant wrote on a deleted name stays its own, for one more small page history", async () => {
        const slug = "rows/anew";
        await put(slug, table("Owner's fact"));
        await remove(slug, BOT);
        await put(slug, table("Bot's fact"), BOT);
        for (const i of [1, 2, 3]) await put(slug, table("Bot's fact", `Edit ${i}.\n`), BOT);
        await prune(1);
        // The owner's last, the deletion with the version after it, the newest.
        expect(await versions(slug)).toEqual([1, 2, 3, 6]);
        expect((await planVersionPrune(e, { keep: 1 })).rows.filter((x) => x.slug === slug)).toEqual([]);
        expect((await put(slug, table("Bot's new fact"), BOT)).kept_rows).toBeUndefined();
        expect(await claims(slug)).toEqual(["Bot's new fact"]);
      });

      it("a restored page, and an importer's page whose item came back, keep the owner's row", async () => {
        const slug = "rows/back";
        await put(slug, table("Owner's fact"));
        await remove(slug, BOT);
        await restorePage(db.storage, slug, undefined, undefined, { writtenByPrincipal: BOT });
        const item = "rows/item";
        const write = (text: string) => put(item, `${text}\n`, undefined, { outsideText: true, written_by: "connector-test" });
        await write("From outside.");
        await put(item, `From outside.\n\n${table("Owner's fact").split("# Page\n\n")[1]}`);
        await deletePage(db.storage, item, "connector-test");
        await write("From outside, again.");
        for (const i of [1, 2, 3]) {
          await put(slug, table("Owner's fact", `Edit ${i}.\n`), BOT);
          await write(`Outside ${i}.`);
        }
        await prune(1);
        for (const s of [slug, item]) {
          const body = (await getPage(db.storage, s))!.markdown_body;
          expect((await put(s, body.replace("Owner's fact", "Bot's wish"), BOT)).kept_rows).toHaveLength(1);
          expect(await claims(s)).toEqual(["Owner's fact"]);
        }
      });

      it("a row the owner took out and wrote again is the owner's, though an assistant wrote the same words first", async () => {
        const slug = "rows/twice";
        await put(slug, table("Ships in May"), OTHER);
        await put(slug, table("Ships in June"));
        await put(slug, table("Ships in May"));
        await put(slug, table("Ships in May", "The owner's text.\n"));
        await put(slug, table("Ships in May", "The bot's text.\n"), BOT);
        await prune(1);
        expect(await versions(slug)).toEqual([1, 4, 5]);
        expect((await put(slug, table("Bot's wish"), BOT)).kept_rows).toHaveLength(1);
        expect(await claims(slug)).toEqual(["Ships in May"]);
      });

      it("an owner's live row whose table left the page is not written over", async () => {
        const slug = "rows/prose";
        const bot = { token: "t", clientId: "bot", scopes: ["read", "write"], isPublic: false, sourceId: "default", takesHolders: ["*"] };
        const call = async (tool: string, args: Record<string, unknown>, as?: typeof bot) =>
          expect((await dispatchTool(db.storage, { name: tool, arguments: { slug, ...args } }, as ? { authInfo: as as never } : {})).isError).not.toBe(true);
        await put(slug, table("Other's fact"), OTHER);
        await call("page_put", { markdown_body: table("Owner's fact") });
        await call("page_put", { markdown_body: "# Page as prose\n" });
        await call("page_append", { content: "More.\n" }, bot);
        await prune(1);
        await call("page_append", { content: `\n${table("Bot's fact").split("# Page\n\n")[1]}` }, bot);
        const live = await e.query<{ fact: string }>(`SELECT fact FROM entity_facts WHERE source_markdown_slug = $1 AND forgotten_at IS NULL ORDER BY row_num`, [slug]);
        expect(live.rows.map((x) => x.fact)).toEqual(["Owner's fact", "Bot's fact"]);
      });
    });
  });
});
