/**
 * Migration 276 (the name a person gives a key): keys from before have none, a name is 1 to 100 characters, and the
 * step goes down and up again.
 * Value: protects=keys surviving the step both ways; fails_when=the CHECK is lost, a key is lost with its name, or a
 * second run of the step fails; why_new=a new column; seam=none
 */
import { expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";

setDefaultTimeout(60_000);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) it(`names a key and keeps it both ways (${name})`, async () => {
  const db = await open();
  const e = db.storage.engine();
  const names = async () => (await e.query<{ display_name: string | null }>(`SELECT display_name FROM access_tokens WHERE name = 'k'`)).rows.map((r) => r.display_name);
  const call = (label: string) => Promise.resolve(e.query(`UPDATE access_tokens SET display_name = $1 WHERE name = 'k'`, [label]));
  try {
    await e.query(`INSERT INTO access_tokens (name, token_hash, scopes) VALUES ('k', 'h', ARRAY['read'])`);
    expect(await names()).toEqual([null]);
    await call("Work laptop");
    for (const bad of ["", "x".repeat(101)]) await expect(call(bad)).rejects.toThrow("display_name");

    await revertLaterThan(e, 276);
    await revertMigration(e, 276);
    expect(Number((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM access_tokens WHERE name = 'k'`)).rows[0]!.n)).toBe(1);
    expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(276));
    expect(await names()).toEqual([null]);
    await call("Work laptop");
    await e.exec(await Bun.file(new URL("../src/core/migrations/276_access_token_display_name.sql", import.meta.url)).text());
    expect(await names()).toEqual(["Work laptop"]);
  } finally {
    await db.close();
  }
});
