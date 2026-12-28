/**
 * Migration 260 (the link to an item's original): old rows read as not looked
 * up yet, code that does not know the column still writes, and up, down and up
 * again leaves everything else alone.
 * Value: protects=a clean up and down, and a rollback that takes the fill's place along; fails_when=the column, its index
 * or its cursor stays behind, or the up is not repeatable; why_new=new column; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import { registerSource } from "../src/core/sources.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const ACCOUNT = "6d2f0c1a-3b4e-4f5a-8b6c-7d8e9f0a1b2c";
const column = async (e: Engine) => (await e.query<{ nullable: string; dflt: string | null }>(
  `SELECT is_nullable AS nullable, column_default AS dflt FROM information_schema.columns WHERE table_name = 'connector_items' AND column_name = 'source_url'`)).rows;
const index = async (e: Engine) => (await e.query(`SELECT 1 FROM pg_indexes WHERE indexname = 'connector_items_no_source_url_idx'`)).rows.length;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 260 (${name})`, () => {
  it("adds a nullable column and its index, applies twice, goes down and up again", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: "conn", kind: "other", pathPrefix: "conn/" });
      await e.query(`INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label) VALUES ($1, 'conn', 'test', 'admin:operator', 'owner@example.test')`, [ACCOUNT]);
      // As code from before the column writes it.
      await e.query(`INSERT INTO connector_items (account_id, external_id, page_slug) VALUES ($1, 'a', 'conn/a')`, [ACCOUNT]);
      await e.query(`INSERT INTO connector_cursors (account_id, stream, cursor) VALUES ($1, 'source_links', '50'), ($1, 'mail', 'x')`, [ACCOUNT]);
      expect(await column(e)).toEqual([{ nullable: "YES", dflt: null }]);
      expect(await index(e)).toBe(1);
      expect((await e.query(`SELECT source_url FROM connector_items`)).rows).toEqual([{ source_url: null }]);
      const sql = readFileSync(join(import.meta.dir, "../src/core/migrations/260_connector_source_url.sql"), "utf8").replace(/--.*$/gm, "");
      for (const statement of sql.split(";").map((s) => s.trim()).filter(Boolean)) await e.query(statement);

      await revertLaterThan(e, 260);
      await revertMigration(e, 260);
      expect(await column(e)).toEqual([]);
      expect(await index(e)).toBe(0);
      expect((await e.query(`SELECT stream FROM connector_cursors`)).rows).toEqual([{ stream: "mail" }]);
      expect((await e.query(`SELECT external_id, page_slug FROM connector_items`)).rows).toEqual([{ external_id: "a", page_slug: "conn/a" }]);

      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(260));
      expect((await column(e)).length).toBe(1);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
