/**
 * Migration 281 (the alert for a folder on the server that stops being read): the new kind can be stored, and going
 * back removes only its rows.
 * Value: protects=the owner's other open problems through an update and its way back; fails_when=the new list of kinds
 * drops one that is in use, or the undo is refused by or deletes a row it should not; why_new=a new list of kinds;
 * seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { NOTIFICATION_KINDS } from "../src/core/notifications/store.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";

setDefaultTimeout(60_000);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 281 (${name})`, () => {
  it("adds one kind and takes only that one back", async () => {
    const db = await open();
    const e = db.storage.engine();
    const kinds = async () => (await e.query<{ kind: string }>(`SELECT kind FROM notifications ORDER BY kind`)).rows.map((r) => r.kind);
    const others = NOTIFICATION_KINDS.filter((k) => k !== "folder_stopped").sort();
    try {
      for (const kind of NOTIFICATION_KINDS) await e.query(`INSERT INTO notifications (source_id, kind, ref) VALUES ('default', $1, 'x')`, [kind]);
      await revertLaterThan(e, 281);
      await revertMigration(e, 281);
      expect(await kinds()).toEqual(others);
      await expect(Promise.resolve(e.query(`INSERT INTO notifications (source_id, kind, ref) VALUES ('default', 'folder_stopped', 'x')`))).rejects.toThrow();
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(281));
      expect(await kinds()).toEqual(others);
      await e.query(`INSERT INTO notifications (source_id, kind, ref) VALUES ('default', 'folder_stopped', 'x')`);
    } finally {
      await db.close();
    }
  });
});
