/**
 * Migration 232 (standing_rules): the table takes only well-formed rules,
 * keeps one open rule per wording, goes with its source, and its down refuses
 * while a rule is proposed or active.
 * Value: protects=a rule row is always consistent with its fact step, and a down never drops the user's saved rules;
 * fails_when=a malformed name or status is stored, two open rules share a name, a rule outlives its source, or the
 * down drops an active rule; why_new=new table; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const has = async (e: Engine) => (await e.query<{ t: string | null }>(`SELECT to_regclass('standing_rules')::text AS t`)).rows[0]!.t !== null;
const INSERT = `INSERT INTO standing_rules (source_id, scope, name, rule, status, fact_action, fact_id, corrected_fact, fact_state, author)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'operator')`;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 232 (${name})`, () => {
  it("takes consistent rules only, one open rule per name, and goes with its source", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('notes-r', 'vault', '/notes-r/')`);
      await e.query(INSERT, ["notes-r", "me", "no-cto-abc123", "Never call her the CTO.", "active", "replace", 7, "She is VP.", "done"]);
      // A second open rule with the same name is refused; a retired one frees it.
      await expect(e.query(INSERT, ["notes-r", "me", "no-cto-abc123", "x", "proposed", "none", null, null, "none"])).rejects.toThrow();
      await e.query(`UPDATE standing_rules SET status = 'retired'`);
      await e.query(INSERT, ["notes-r", "me", "no-cto-abc123", "x", "proposed", "none", null, null, "none"]);
      // Malformed rows.
      await expect(e.query(INSERT, ["notes-r", "me", "Bad Name", "x", "proposed", "none", null, null, "none"])).rejects.toThrow();
      await expect(e.query(INSERT, ["notes-r", "us", "ok-1", "x", "proposed", "none", null, null, "none"])).rejects.toThrow();
      await expect(e.query(INSERT, ["notes-r", "me", "ok-2", "x", "maybe", "none", null, null, "none"])).rejects.toThrow();
      await expect(e.query(INSERT, ["notes-r", "me", "ok-3", "x", "proposed", "replace", 7, null, "waiting"])).rejects.toThrow();
      await expect(e.query(INSERT, ["notes-r", "me", "ok-4", "x", "proposed", "none", 7, null, "none"])).rejects.toThrow();
      await expect(e.query(INSERT, ["notes-r", "me", "ok-5", "x", "proposed", "withdraw", 7, null, "none"])).rejects.toThrow();
      await expect(e.query(INSERT, ["notes-r", "me", "ok-6", "x".repeat(301), "proposed", "none", null, null, "none"])).rejects.toThrow();
      await e.query(`DELETE FROM sources WHERE id = 'notes-r'`);
      expect((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM standing_rules`)).rows[0]!.n).toBe(0);
    } finally {
      await db.close();
    }
  });

  it("its down refuses while a rule is open, then drops the table; up applies again", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(INSERT, ["default", "me", "keep-1", "Use metric units.", "active", "none", null, null, "none"]);
      await revertLaterThan(e, 232);
      await expect(revertMigration(e, 232)).rejects.toThrow(/proposed or active/);
      expect(await has(e)).toBe(true);
      await e.query(`UPDATE standing_rules SET status = 'retired'`);
      await revertMigration(e, 232);
      expect(await has(e)).toBe(false);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(232));
      expect(await has(e)).toBe(true);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
