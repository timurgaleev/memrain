/**
 * The orphans-purge deletes must stay anti joins at any brain size.
 *
 * `x NOT IN (SELECT id FROM chunks)` plans as a per-row SubPlan once the chunk
 * ids no longer fit in work_mem: every candidate row rescans the materialized
 * chunk list. A brain with ~215k chunks and the default 4MB work_mem planned
 * it at a cost of ~683M and the phase died on the statement timeout every
 * night. NOT EXISTS plans as a hash or merge anti join instead.
 *
 * Value: protects=orphans-purge finishes on a large brain; fails_when=a purge
 * delete goes back to NOT IN (or any per-row subplan); why_new=cycle.test.ts
 * runs the phase on a handful of rows, where every plan is fast; seam=none
 * no_claim=plan shape only, the prod timeout itself is not reproduced
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { orphansPurgePhase } from "../src/core/cycle/orphans-purge.ts";
import { entityId } from "../src/core/entities.ts";
import type { Storage } from "../src/core/storage.ts";
import { countQueries } from "./helpers/query-count.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

setDefaultTimeout(120_000);

const CHUNKS = 20_000;

for (const eng of storageEngines(process.env["MEMRAIN_TEST_POSTGRES_URL"])) {
  describe(`orphans-purge plans (${eng.name})`, () => {
    let storage: Storage;
    let close: () => Promise<void>;

    beforeAll(async () => {
      ({ storage, close } = await eng.open());
      const e = storage.engine();
      await e.exec(`
        INSERT INTO documents (id, source_path, title) VALUES ('d1', 'page://big', 'Big');
        INSERT INTO chunks (id, document_id, chunk_index, content)
          SELECT 'chunk-' || lpad(g::text, 12, '0'), 'd1', g, 'x'
            FROM generate_series(1, ${CHUNKS}) g;
        INSERT INTO entities (id, type, name) VALUES
          ('${entityId("wikilink", "Kept")}', 'wikilink', 'Kept'),
          ('${entityId("wikilink", "Lonely")}', 'wikilink', 'Lonely');
        INSERT INTO entity_mentions (chunk_id, entity_id, surface_form)
          SELECT id, '${entityId("wikilink", "Kept")}', 'Kept' FROM chunks;
        ANALYZE chunks;
        ANALYZE entity_mentions;
      `);
    });

    afterAll(async () => {
      await close();
    });

    it("plans every purge delete without a per-row subplan", async () => {
      const e = storage.engine();
      const { sql } = await countQueries(e, () => orphansPurgePhase(e));
      const deletes = sql.filter((s) => /^DELETE\b/i.test(s));
      expect(deletes.length).toBe(3);
      for (const stmt of deletes) {
        const plan = await e.transaction(async (tx) => {
          await tx.query(`SET LOCAL work_mem = '64kB'`);
          const r = await tx.query<{ "QUERY PLAN": string }>(`EXPLAIN ${stmt}`);
          return r.rows.map((row) => row["QUERY PLAN"]).join("\n");
        });
        expect({ stmt, perRowSubPlan: /SubPlan/.test(plan) }).toEqual({ stmt, perRowSubPlan: false });
      }
    });

    it("deletes an entity with no mentions and keeps one that has them", async () => {
      const e = storage.engine();
      await e.exec(`INSERT INTO entities (id, type, name) VALUES ('${entityId("tag", "gone")}', 'tag', 'gone') ON CONFLICT DO NOTHING`);
      const r = await orphansPurgePhase(e);
      expect(r.deleted.entities).toBeGreaterThanOrEqual(1);
      const left = await e.query<{ name: string }>(`SELECT name FROM entities ORDER BY name`);
      expect(left.rows.map((x) => x.name)).toEqual(["Kept"]);
    });
  });
}
