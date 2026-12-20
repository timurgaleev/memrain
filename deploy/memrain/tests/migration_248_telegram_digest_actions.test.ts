/**
 * Migration 248 (digest actions from Telegram): a delivery keeps its message
 * id and numbered loop ids, an update keeps the loops its reply closed, and
 * the down hands loops closed from Telegram to codes the release before can
 * reopen.
 * Value: protects=a downgrade leaving no loop hidden behind a close code the old release cannot undo, and a clean
 * down and up; fails_when=the down keeps owner_not_needed/owner_done rows or a column, or the up is not repeatable;
 * why_new=new columns and a down that rewrites close codes; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import { registerSource } from "../src/core/sources.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const column = async (e: Engine, table: string, col: string) => (await e.query<{ n: number }>(
  `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = $1 AND column_name = $2`, [table, col])).rows[0]!.n === 1;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 248 (${name})`, () => {
  it("adds the digest's message and items; the down reopens nothing but leaves no unknown close code", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(`INSERT INTO digest_deliveries (recipient, day, chat_id, state, sent_at, message_id, loop_ids) VALUES ('operator', '2026-12-11', 11, 'sent', now(), 500, '{3,1,2}')`);
      expect((await e.query<{ loop_ids: unknown }>(`SELECT loop_ids FROM digest_deliveries`)).rows[0]!.loop_ids).toBeDefined();
      await registerSource(e, { id: "s", kind: "vault", pathPrefix: "/s" });
      for (const [key, closedBy, status] of [["a", "owner_not_needed", "dropped"], ["b", "owner_done", "done"], ["c", "reply", "done"]] as const) {
        await e.query(
          `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, summary, opened_at, last_activity_at, status, closed_by, closed_at)
           VALUES ('s', $1, 'unanswered_inbound', 'deterministic', 'mail', $1, now(), now(), $2, $3, now())`, [key, status, closedBy]);
      }

      await revertLaterThan(e, 248);
      await revertMigration(e, 248);
      expect((await e.query(`SELECT dedup_key, status, closed_by FROM open_loops ORDER BY dedup_key`)).rows).toEqual([
        { dedup_key: "a", status: "dropped", closed_by: "not_reply_needed" },
        { dedup_key: "b", status: "done", closed_by: "owner" },
        { dedup_key: "c", status: "done", closed_by: "reply" },
      ]);
      expect(await column(e, "digest_deliveries", "message_id")).toBe(false);
      expect(await column(e, "digest_deliveries", "loop_ids")).toBe(false);
      expect(await column(e, "telegram_updates", "undo_loops")).toBe(false);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(248));
      expect((await e.query(`SELECT loop_ids FROM digest_deliveries`)).rows).toEqual([{ loop_ids: [] }]);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
