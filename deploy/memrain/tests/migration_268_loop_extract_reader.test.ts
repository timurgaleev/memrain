/**
 * Migration 268 (how a page was read for promises): a page read before counts as reader 1 with no speaker asked about,
 * code of the release before still writes its row, and the step goes down and up again without losing what was read.
 * Value: protects=no page of the current list being read (and paid for) again through the upgrade or a rollback;
 * fails_when=an old row or an old write becomes reader 2 or has labels, a scan row is lost on the way, or the up is not
 * repeatable; why_new=new columns; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const NEW = ["owner_hash", "owner_labels", "reader"];
const columns = async (e: Engine) => (await e.query<{ c: string }>(
  `SELECT column_name AS c FROM information_schema.columns WHERE table_name = 'loop_extract_scans' AND column_name = ANY($1::text[]) ORDER BY 1`, [NEW])).rows.map((r) => r.c);
/** The write of the release before: it names none of the three. */
const oldWrite = (e: Engine) => e.query(
  `INSERT INTO loop_extract_scans (source_id, page_slug, content_hash, outcome, loops, scanned_at) VALUES ('mail', 'mail/a', 'h1', 'empty', 0, now())
   ON CONFLICT (source_id, page_slug) DO UPDATE SET content_hash = EXCLUDED.content_hash, scanned_at = now()`);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 268 (${name})`, () => {
  it("defaults old rows and old writes, keeps the rows down and up, and applies once more without harm", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: "mail", kind: "mailbox", pathPrefix: "/mail" });
      await putPage(db.storage, { slug: "mail/a", title: "A", markdown_body: "x", source_id: "mail" });
      const rows = async (cols = "") => (await e.query(`SELECT page_slug, content_hash${cols} FROM loop_extract_scans`)).rows;
      const old = [{ page_slug: "mail/a", content_hash: "h1", reader: 1, owner_labels: null, owner_hash: null }];
      await oldWrite(e);
      expect(await rows(", reader, owner_labels, owner_hash")).toEqual(old);
      await e.query(`UPDATE loop_extract_scans SET reader = 2, owner_labels = '{Speaker 2}', owner_hash = 'h1'`);

      await revertLaterThan(e, 268);
      await revertMigration(e, 268);
      expect(await columns(e)).toEqual([]);
      await oldWrite(e);
      expect(await rows()).toEqual([{ page_slug: "mail/a", content_hash: "h1" }]);

      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(268));
      expect(await rows(", reader, owner_labels, owner_hash")).toEqual(old);
      expect((await runMigrations(e)).applied).toEqual([]);
      await e.exec(await Bun.file(new URL("../src/core/migrations/268_loop_extract_reader.sql", import.meta.url)).text());
      expect(await columns(e)).toEqual(NEW);
    } finally {
      await db.close();
    }
  });
});
