/**
 * Migrations 230 (facts_window_reads, facts_page_cuts) and 231
 * (sources.extract_atoms). 230's tables take only well-formed rows and go with
 * their page; 231's column defaults on. Each down refuses unless it is the
 * latest migration; 231's refuses while a source has atoms off.
 * Value: protects=the memo stays text-free and tied to its page, every source keeps atoms on until turned off, and
 * a down never silently sends an opted-out source back to the model; fails_when=a malformed key is stored, a memo
 * outlives its page, the column defaults off, or the down drops an off flag; why_new=new tables and column; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const KEY = "b".repeat(64);
const has = async (e: Engine, t: string) => (await e.query<{ t: string | null }>(`SELECT to_regclass($1)::text AS t`, [t])).rows[0]!.t !== null;
const col = async (e: Engine) => (await e.query<{ n: number }>(
  `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'sources' AND column_name = 'extract_atoms'`,
)).rows[0]!.n === 1;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migrations 230-231 (${name})`, () => {
  it("230: a text-free memo that goes with its page; its down drops both tables", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(`INSERT INTO pages (slug, type, markdown_body, content_hash) VALUES ('notes/x', 'note', 'b', 'h')`);
      await e.query(`INSERT INTO facts_window_reads (source_id, slug, read_key, facts) VALUES ('default', 'notes/x', $1, 2)`, [KEY]);
      await e.query(`INSERT INTO facts_page_cuts (source_id, slug, content_hash) VALUES ('default', 'notes/x', 'h')`);
      await expect(e.query(`INSERT INTO facts_window_reads (source_id, slug, read_key) VALUES ('default', 'notes/x', 'not-a-hash')`)).rejects.toThrow();
      await expect(e.query(`INSERT INTO facts_window_reads (source_id, slug, read_key) VALUES ('default', 'notes/none', $1)`, [KEY])).rejects.toThrow();
      await expect(e.query(`INSERT INTO facts_window_reads (source_id, slug, read_key, facts) VALUES ('default', 'notes/x', $1, -1)`, ["c".repeat(64)])).rejects.toThrow();
      await e.query(`DELETE FROM pages WHERE slug = 'notes/x'`);
      expect((await e.query<{ n: number }>(`SELECT ((SELECT count(*) FROM facts_window_reads) + (SELECT count(*) FROM facts_page_cuts))::int AS n`)).rows[0]!.n).toBe(0);

      await revertLaterThan(e, 230);
      await revertMigration(e, 230);
      expect(await has(e, "facts_window_reads")).toBe(false);
      expect(await has(e, "facts_page_cuts")).toBe(false);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(230));
      expect(await has(e, "facts_window_reads")).toBe(true);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });

  it("231: atoms on by default; its down keeps a source that turned them off", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('notes-z', 'vault', '/notes-z/')`);
      expect((await e.query<{ v: boolean }>(`SELECT extract_atoms AS v FROM sources WHERE id = 'notes-z'`)).rows[0]!.v).toBe(true);
      await e.query(`UPDATE sources SET extract_atoms = false WHERE id = 'notes-z'`);

      await revertLaterThan(e, 231);
      await expect(revertMigration(e, 231)).rejects.toThrow(/extract_atoms off/);
      expect(await col(e)).toBe(true);
      await e.query(`UPDATE sources SET extract_atoms = true WHERE id = 'notes-z'`);
      await revertMigration(e, 231);
      expect(await col(e)).toBe(false);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(231));
      expect(await col(e)).toBe(true);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
