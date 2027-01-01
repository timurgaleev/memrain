/**
 * Migration 284 (a page's versions keep which capture left them there): versions written before it have none, and a
 * step back drops only the three columns.
 * Value: protects=an update or a step back while captures wait loses no version and stops no write; fails_when=a column
 * is required, or the undo takes more than it added; why_new=new columns on the table every page write adds to; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { putPage } from "../src/core/pages.ts";
import { addPageKinds, migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";

setDefaultTimeout(60_000);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 284 (${name})`, () => {
  it("adds empty marks to the versions there are, and goes back without touching them", async () => {
    const db = await open();
    const e = db.storage.engine();
    const back = async () => { await revertLaterThan(e, 284); await revertMigration(e, 284); await addPageKinds(e); };
    const versions = async () => (await e.query(`SELECT version_n, body_snapshot FROM page_versions ORDER BY version_n`)).rows;
    try {
      await back();
      await putPage(db.storage, { slug: "notes/a", markdown_body: "before" });
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(284));
      expect((await e.query(`SELECT capture_accepted_at, capture_id, capture_wrote FROM page_versions`)).rows)
        .toEqual([{ capture_accepted_at: null, capture_id: null, capture_wrote: null }]);
      await e.query(`UPDATE page_versions SET capture_accepted_at = now(), capture_id = 'ingest:x', capture_wrote = TRUE`);
      await back();
      await putPage(db.storage, { slug: "notes/a", markdown_body: "after" });
      expect(await versions()).toEqual([{ version_n: 1, body_snapshot: "before" }, { version_n: 2, body_snapshot: "after" }]);
      await runMigrations(e);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
