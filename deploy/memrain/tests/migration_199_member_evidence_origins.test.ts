import { describe, expect, it } from "bun:test";
import { runMigrationsSwitched } from "./helpers/collections.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import type { Engine } from "../src/core/engine/interface.ts";

const tables = async (e: Engine) => (await e.query<{ table_name: string }>(
  `SELECT table_name FROM information_schema.tables WHERE table_name IN ('chat_answer_evidence', 'raw_data_origins') ORDER BY 1`)).rows.map(r => r.table_name);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 199 (${name})`, () => {
  // Value: protects=199 adds the answer evidence and raw payload origin tables, their rows go with the message
  // or payload they describe, and the down file drops both; fails_when=a record outlives its row or 199 cannot
  // be reverted and reapplied.
  it("adds chat_answer_evidence and raw_data_origins, and reverts and reapplies", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      expect(await tables(e)).toEqual(["chat_answer_evidence", "raw_data_origins"]);
      const raw = (await e.query<{ id: number }>(`INSERT INTO raw_data (slug, source, data) VALUES ('a', 'x', '{}'::jsonb) RETURNING id`)).rows[0]!.id;
      await e.query(`INSERT INTO raw_data_origins (raw_data_id, source_id) VALUES ($1, 'default')`, [raw]);
      await e.query(`DELETE FROM raw_data WHERE id = $1`, [raw]);
      expect((await e.query(`SELECT 1 FROM raw_data_origins`)).rows).toEqual([]);

      await revertLaterThan(e, 198);
      expect(await tables(e)).toEqual([]);
      expect((await runMigrationsSwitched(e)).applied.map(m => m.id)).toEqual(migrationIdsFrom(199));
      expect(await tables(e)).toEqual(["chat_answer_evidence", "raw_data_origins"]);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally { await db.close(); }
  });
});
