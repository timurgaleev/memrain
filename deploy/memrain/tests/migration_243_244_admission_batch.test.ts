/**
 * Migrations 243 (waiting-jobs index) and 244 (batch lane ledger): up, the
 * checks on the new tables, down to before 243, and up again.
 * Value: protects=both migrations apply twice and revert cleanly; fails_when=the index or tables are missing, a
 * bad state or hash is accepted, or a down leaves them behind; why_new=new migrations; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";

setDefaultTimeout(60_000);

const JOB = `INSERT INTO llm_batch_jobs (phase, model, client_token, bucket, input_key, output_prefix, records)
             VALUES ('p', 'm', $1, 'b', 'k', 'o/', 1) RETURNING id`;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migrations 243-244 (${name})`, () => {
  it("index and ledger tables, bounded by their checks; the downs remove them", async () => {
    const db = await open();
    const e = db.storage.engine();
    const reg = async (n: string) => (await e.query<{ t: string | null }>(`SELECT to_regclass($1)::text AS t`, [n])).rows[0]!.t;
    try {
      expect(await reg("jobs_pending_kind_idx")).not.toBeNull();
      const id = (await e.query<{ id: string }>(JOB, ["tok1"])).rows[0]!.id;
      await expect(e.query(JOB, ["bad token!"])).rejects.toThrow();
      await e.query(`INSERT INTO llm_batch_items (phase, request_hash, state, batch_id, record_id) VALUES ('p', $1, 'in_batch', $2, 'R0000001')`, ["a".repeat(64), id]);
      await expect(e.query(`INSERT INTO llm_batch_items (phase, request_hash, state) VALUES ('p', 'xyz', 'in_batch')`)).rejects.toThrow();
      await expect(e.query(`INSERT INTO llm_batch_items (phase, request_hash, state) VALUES ('p', $1, 'done')`, ["b".repeat(64)])).rejects.toThrow();

      await revertLaterThan(e, 244);
      await revertMigration(e, 244);
      expect(await reg("llm_batch_items")).toBeNull();
      expect(await reg("llm_batch_jobs")).toBeNull();
      await revertMigration(e, 243);
      expect(await reg("jobs_pending_kind_idx")).toBeNull();
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(243));
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
