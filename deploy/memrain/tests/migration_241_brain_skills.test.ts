/**
 * Migration 241 (brain_skills): agent-written skill versions take only valid
 * names, states and hashes, one version number per name, one enabled version
 * per name, sharing only while enabled, and the down drops the table when it
 * is the latest migration.
 * Value: protects=two versions of one skill can never be served at once, and a draft is never shared;
 * fails_when=a second enabled version, a shared draft, a bad name or hash is stored, or the down is not reversible;
 * why_new=new table; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const has = async (e: Engine) => (await e.query<{ t: string | null }>(`SELECT to_regclass('brain_skills')::text AS t`)).rows[0]!.t !== null;
const SHA = "a".repeat(64);
const INSERT = `INSERT INTO brain_skills (name, version, body, body_sha, state, shared, author) VALUES ($1, $2, 'x', $3, $4, $5, 't')`;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 241 (${name})`, () => {
  it("one version number and one enabled version per name, sharing only when enabled; down and up again", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(INSERT, ["my-skill", 1, SHA, "enabled", true]);
      await expect(e.query(INSERT, ["my-skill", 1, SHA, "draft", false])).rejects.toThrow();
      await expect(e.query(INSERT, ["my-skill", 2, SHA, "enabled", false])).rejects.toThrow();
      await expect(e.query(INSERT, ["my-skill", 3, SHA, "draft", true])).rejects.toThrow();
      await expect(e.query(INSERT, ["My Skill", 1, SHA, "draft", false])).rejects.toThrow();
      await expect(e.query(INSERT, ["other", 1, "nothex", "draft", false])).rejects.toThrow();
      await expect(e.query(INSERT, ["other", 1, SHA, "live", false])).rejects.toThrow();
      await e.query(INSERT, ["my-skill", 2, SHA, "checked", false]);

      await revertLaterThan(e, 241);
      await revertMigration(e, 241);
      expect(await has(e)).toBe(false);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(241));
      expect(await has(e)).toBe(true);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
