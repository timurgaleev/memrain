/**
 * Migration 259 (what the promises extractor left out): an old row reads as
 * nothing left out, code of the release before still writes its row, and the
 * step goes down and up again without losing what was read.
 * Value: protects=no page being read (and paid for) again through the upgrade or a rollback; fails_when=the column has no
 * default, a scan row is lost on the way, or the up is not repeatable; why_new=new column; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const column = async (e: Engine) => (await e.query<{ n: number }>(
  `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'loop_extract_scans' AND column_name = 'dropped'`)).rows[0]!.n;
/** The write of the release before: it names no `dropped`. */
const oldWrite = (e: Engine) => e.query(
  `INSERT INTO loop_extract_scans (source_id, page_slug, content_hash, outcome, loops, scanned_at) VALUES ('mail', 'mail/a', 'h1', 'empty', 0, now())
   ON CONFLICT (source_id, page_slug) DO UPDATE SET content_hash = EXCLUDED.content_hash, scanned_at = now()`);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 259 (${name})`, () => {
  it("defaults old rows and old writes, keeps the rows down and up, and applies once more without harm", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: "mail", kind: "mailbox", pathPrefix: "/mail" });
      await putPage(db.storage, { slug: "mail/a", title: "A", markdown_body: "x", source_id: "mail" });
      const rows = async (cols: string) => (await e.query(`SELECT page_slug, content_hash${cols} FROM loop_extract_scans`)).rows;
      await oldWrite(e);
      expect(await rows(", dropped")).toEqual([{ page_slug: "mail/a", content_hash: "h1", dropped: {} }]);

      await revertLaterThan(e, 259);
      await revertMigration(e, 259);
      expect(await column(e)).toBe(0);
      await oldWrite(e);
      expect(await rows("")).toEqual([{ page_slug: "mail/a", content_hash: "h1" }]);

      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(259));
      expect(await rows(", dropped")).toEqual([{ page_slug: "mail/a", content_hash: "h1", dropped: {} }]);
      expect((await runMigrations(e)).applied).toEqual([]);
      const sql = await Bun.file(new URL("../src/core/migrations/259_loop_extract_dropped.sql", import.meta.url)).text();
      await e.exec(sql);
      expect(await column(e)).toBe(1);
    } finally {
      await db.close();
    }
  });
});
