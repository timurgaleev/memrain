/**
 * Migration 250 (open_loops.kept_at, the owner's Bring back against the freshness close): the column comes and goes
 * cleanly, and the down puts back the promises this release closed as too old or as automated mail.
 * Value: protects=a clean up, down and up again, and no loop left hidden after a rollback; fails_when=the down leaves
 * the column, the up is not repeatable, a staleness or transactional close of a read-out loop stays closed after the
 * down, or a loop closed another way (an old reply-owed loop gone stale, a promise the owner closed) is reopened;
 * why_new=a new column; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import { registerSource } from "../src/core/sources.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const column = async (e: Engine) => (await e.query<{ n: number }>(
  `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'open_loops' AND column_name = 'kept_at'`)).rows[0]!.n === 1;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 250 (${name})`, () => {
  it("adds open_loops.kept_at; the down drops it and reopens only this release's closes", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: "mail", kind: "mailbox", pathPrefix: "mail/" });
      const loop = async (key: string, detector: string, closedBy: string) => (await e.query<{ id: number }>(
        `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, summary, opened_at, last_activity_at, status, closed_at, closed_by)
         VALUES ('mail', $1, 'commitment_owed_by_me', $2, 'mail', 'Send the deck', now(), now(), 'stale', now(), $3) RETURNING id`,
        [key, detector, closedBy])).rows[0]!.id;
      const stale = await loop("k1", "llm_extract", "staleness");
      const transactional = await loop("k2", "llm_extract", "transactional");
      const oldReply = await loop("k3", "deterministic", "staleness");
      const owner = await loop("k4", "llm_extract", "owner");
      await e.query(`UPDATE open_loops SET kept_at = now() WHERE id = $1`, [owner]);

      await revertLaterThan(e, 250);
      await revertMigration(e, 250);
      expect(await column(e)).toBe(false);
      const states = (await e.query<{ id: number; status: string; closed_by: string | null }>(
        `SELECT id, status, closed_by FROM open_loops ORDER BY id`)).rows.map((r) => [Number(r.id), r.status, r.closed_by]);
      expect(states).toEqual([
        [Number(stale), "open", null], [Number(transactional), "open", null],
        [Number(oldReply), "stale", "staleness"], [Number(owner), "stale", "owner"],
      ]);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(250));
      expect(await column(e)).toBe(true);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
