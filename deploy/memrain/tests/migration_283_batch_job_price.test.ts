/**
 * Migration 283 (a batch job keeps the price it was held at, each request its maximum, a hold its job, a call the
 * provider turned away its own outcome, and a booked row whether part of its cost is unknown): a job sent before it has none and stays collectable.
 * Value: protects=an update or a step back while a batch is out loses neither the job nor its hold; fails_when=the
 * column is required, or the undo drops more than it added or stops at a row only the new version writes; why_new=new column on a table with work in flight; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";

setDefaultTimeout(60_000);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 283 (${name})`, () => {
  it("adds an empty price to a job already out and goes back without touching the job", async () => {
    const db = await open();
    const e = db.storage.engine();
    const jobs = async (cols: string) => (await e.query(`SELECT ${cols} FROM llm_batch_jobs`)).rows;
    try {
      await revertLaterThan(e, 283);
      await revertMigration(e, 283);
      await e.query(
        `INSERT INTO llm_batch_jobs (phase, model, client_token, bucket, input_key, output_prefix, records, reserved_usd)
         VALUES ('p', 'm', 't', 'b', 'in', 'out/', 100, 0.5)`);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(283));
      expect(await jobs("status, price")).toEqual([{ status: "submitting", price: null }]);
      await revertLaterThan(e, 283);
      await revertMigration(e, 283);
      expect(await jobs("status, records")).toEqual([{ status: "submitting", records: 100 }]);
      await expect(e.query(`INSERT INTO mcp_spend_log (operation, spend_cents, outcome) VALUES ('p', 0, 'rejected')`)).rejects.toThrow();
      await runMigrations(e);
      await e.query(`INSERT INTO mcp_spend_log (operation, spend_cents, outcome) VALUES ('p', 0, 'rejected'), ('p', 1, 'ok')`);
      expect((await e.query(`UPDATE mcp_spend_log SET cost_incomplete = NOT cost_incomplete WHERE outcome = 'ok' RETURNING cost_incomplete`)).rows).toEqual([{ cost_incomplete: true }]);
      await e.query(`UPDATE llm_batch_items SET max_usd = 0.000001`);
      await e.query(`INSERT INTO mcp_spend_reservations (reservation_id, client_id, estimated_cents, model, provider, status, expires_at, job_id)
                     VALUES (gen_random_uuid(), 'c', 1, 'm', 'bedrock', 'pending', now() + interval '1 day', 'job-1')`);
      await revertLaterThan(e, 283);
      await revertMigration(e, 283);
      expect((await e.query(`SELECT outcome FROM mcp_spend_log ORDER BY spend_cents`)).rows).toEqual([{ outcome: "refused" }, { outcome: "ok" }]);
      expect((await e.query(`SELECT status FROM mcp_spend_reservations`)).rows).toEqual([{ status: "pending" }]);
      await runMigrations(e);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
