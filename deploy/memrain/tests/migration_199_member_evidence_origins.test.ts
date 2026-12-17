import { describe, expect, it } from "bun:test";
import { runMigrationsSwitched } from "./helpers/collections.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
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

      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      await revertMigration(e, 223);
      await revertMigration(e, 222);
      await revertMigration(e, 221);

      await revertMigration(e, 220);
      await revertMigration(e, 219);
      await revertMigration(e, 218);

      await revertMigration(e, 217);
      await revertMigration(e, 216);
      await revertMigration(e, 215);
      await revertMigration(e, 214);
      await revertMigration(e, 213);
      await revertMigration(e, 212);
      await revertMigration(e, 211);

      await revertMigration(e, 210);
      await revertMigration(e, 209);

      await revertMigration(e, 208);
      await revertMigration(e, 207);

      await revertMigration(e, 206);

      await revertMigration(e, 205);
      await revertMigration(e, 204);
      await revertMigration(e, 203);

      await revertMigration(e, 202);
      await revertMigration(e, 201);
      await revertMigration(e, 200);
      await revertMigration(e, 199);
      expect(await tables(e)).toEqual([]);
      expect((await runMigrationsSwitched(e)).applied.map(m => m.id)).toEqual([199, 200, 201, 202, 203, 204, 205, 206, 207, 208, 209, 210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227]);
      expect(await tables(e)).toEqual(["chat_answer_evidence", "raw_data_origins"]);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally { await db.close(); }
  });
});
