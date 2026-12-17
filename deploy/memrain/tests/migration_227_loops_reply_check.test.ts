/**
 * Migration 227: the reply verdict columns on open_loops (reply_check,
 * reply_check_key, reply_check_reason, reply_checked_at). Its down file drops
 * them, reopens the loops the judge closed, and refuses unless 227 is the latest migration.
 * Value: protects=only 'needed' / 'not_needed' verdicts and bounded keys and reasons are stored, an existing loop
 * starts with no verdict, and a clean down and up; fails_when=another verdict value or an oversized reason is accepted,
 * a loop gains a verdict from the migration, the down leaves a column behind, or a rollback keeps judge-closed loops
 * hidden (or reopens one the owner closed).
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { discoverMigrations, revertMigration, runMigrations } from "../src/core/migrate.ts";
import { registerSource } from "../src/core/sources.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const COLUMNS = ["reply_check", "reply_check_key", "reply_check_reason", "reply_checked_at"];
const columns = async (e: Engine) => (await e.query<{ column_name: string }>(
  `SELECT column_name FROM information_schema.columns WHERE table_name = 'open_loops' AND column_name = ANY($1::text[]) ORDER BY column_name`,
  [COLUMNS])).rows.map(r => r.column_name);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 227 (${name})`, () => {
  it("adds the reply verdict columns with their checks; its down removes them", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      expect(Math.max(...discoverMigrations().map((m) => m.id))).toBe(227);
      await registerSource(e, { id: "mail", kind: "mailbox", pathPrefix: "mail/" });
      const insert = (key: string) => e.query<{ id: number }>(
        `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, summary, opened_at, last_activity_at)
         VALUES ('mail', $1, 'unanswered_inbound', 'deterministic', 'mail', 'Reply owed', now(), now()) RETURNING id`, [key]);
      const id = (await insert("k1")).rows[0]!.id;
      expect((await e.query(`SELECT reply_check, reply_check_key, reply_check_reason, reply_checked_at FROM open_loops WHERE id = $1`, [id])).rows)
        .toEqual([{ reply_check: null, reply_check_key: null, reply_check_reason: null, reply_checked_at: null }]);
      await e.query(`UPDATE open_loops SET reply_check = 'needed', reply_check_key = 'v1:x', reply_check_reason = 'asks a question', reply_checked_at = now() WHERE id = $1`, [id]);
      await expect(e.query(`UPDATE open_loops SET reply_check = 'maybe' WHERE id = $1`, [id])).rejects.toThrow();
      await expect(e.query(`UPDATE open_loops SET reply_check_key = '' WHERE id = $1`, [id])).rejects.toThrow();
      await expect(e.query(`UPDATE open_loops SET reply_check_reason = $2 WHERE id = $1`, [id, "r".repeat(201)])).rejects.toThrow();
      await expect(e.query(`UPDATE open_loops SET status = 'dropped', closed_at = now(), closed_by = 'not_reply_needed' WHERE id = $1`, [id])).resolves.toBeDefined();

      const ownerClosed = (await insert("k2")).rows[0]!.id;
      await e.query(`UPDATE open_loops SET status = 'dropped', closed_at = now(), closed_by = 'owner' WHERE id = $1`, [ownerClosed]);

      await revertMigration(e, 227);
      expect(await columns(e)).toEqual([]);
      expect((await e.query(`SELECT status, closed_by, closed_at FROM open_loops WHERE id = $1`, [id])).rows).toEqual([{ status: "open", closed_by: null, closed_at: null }]);
      expect((await e.query(`SELECT status, closed_by FROM open_loops WHERE id = $1`, [ownerClosed])).rows).toEqual([{ status: "dropped", closed_by: "owner" }]);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual([227]);
      expect(await columns(e)).toEqual(COLUMNS);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
