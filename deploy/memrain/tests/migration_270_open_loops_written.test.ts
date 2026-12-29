/**
 * Migration 270 (promises read out of notes and documents): the two new kinds are stored, and the step goes down and
 * up again.
 * Value: protects=a rollback of the release that adds them; fails_when=a note's or a document's item is refused, an
 * unknown kind is stored, the down stops on such rows or takes a mail's with them, or the up is not repeatable;
 * why_new=a widened check; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import { putPage } from "../src/core/pages.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const loop = (e: Engine, kind: string) => e.query(
  `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, page_slug, summary, evidence, confidence, opened_at, last_activity_at)
   VALUES ('default', $1, 'commitment_owed_by_me', 'llm_extract', $1, 'p/' || $1, 'x', '[]', 0.6, now(), now())`, [kind]);
const kinds = async (e: Engine) => (await e.query<{ kind: string }>(`SELECT kind FROM open_loops ORDER BY kind`)).rows.map((r) => r.kind);
const scans = async (e: Engine) => (await e.query<{ s: string }>(`SELECT page_slug AS s FROM loop_extract_scans ORDER BY 1`)).rows.map((r) => r.s);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 270 (${name})`, () => {
  it("stores both kinds, takes them and their reads out on the way down, and goes up again", async () => {
    const db = await open();
    const e = db.storage.engine();
    const refused = async (kind: string) => { await expect(Promise.resolve(loop(e, kind))).rejects.toThrow(); };
    try {
      for (const kind of ["mail", "note", "file"]) {
        await putPage(db.storage, { slug: `p/${kind}`, title: kind, markdown_body: "x", source_id: "default" });
        await loop(e, kind);
        await e.query(`INSERT INTO loop_extract_scans (source_id, page_slug, content_hash, outcome, loops, scanned_at) VALUES ('default', $1, 'h', 'extracted', 1, now())`, [`p/${kind}`]);
      }
      await refused("diary");

      await revertLaterThan(e, 270);
      await revertMigration(e, 270);
      expect(await kinds(e)).toEqual(["mail"]);
      expect(await scans(e)).toEqual(["p/mail"]);
      await refused("note");

      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(270));
      await e.exec(await Bun.file(new URL("../src/core/migrations/270_open_loops_written.sql", import.meta.url)).text());
      await loop(e, "file");
      expect(await kinds(e)).toEqual(["file", "mail"]);
    } finally {
      await db.close();
    }
  });
});
