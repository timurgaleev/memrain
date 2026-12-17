import { describe, expect, it } from "bun:test";
import { runMigrationsSwitched } from "./helpers/collections.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { discoverMigrations, revertMigration, runMigrations } from "../src/core/migrate.ts";
import type { Engine } from "../src/core/engine/interface.ts";

/** The offboarding's batched reads: table, key columns after source_id (with their types), and the index for them. */
const BATCHED: ReadonlyArray<[string, Array<[string, string]>, string]> = [
  ["chunks", [["id", "text"]], "chunks_source_key_idx"],
  ["documents", [["id", "text"]], "documents_source_key_idx"],
  ["entity_facts", [["id", "bigint"]], "entity_facts_source_key_idx"],
  ["timeline_events", [["id", "bigint"]], "timeline_events_source_key_idx"],
  ["links", [["id", "bigint"]], "links_source_key_idx"],
  ["ingest_log", [["id", "bigint"]], "ingest_log_source_key_idx"],
  ["tags", [["slug", "text"], ["tag", "text"]], "tags_source_key_idx"],
  ["page_versions", [["slug", "text"], ["version_n", "integer"]], "page_versions_source_key_idx"],
  ["page_aliases", [["alias_norm", "text"], ["slug", "text"]], "page_aliases_source_key_idx"],
  ["write_gate_holds", [["id", "bigint"]], "write_gate_holds_source_key_idx"],
];

const INDEXES = [
  ...BATCHED.map(([, , index]) => index),
  "connector_accounts_provider_label_idx",
  "derived_origins_origin_key_idx",
  "entity_facts_superseded_by_idx",
  "jobs_member_offboard_open_idx",
  "pages_live_person_idx",
].sort();

/** The plan of `sql` with sequential scans priced out, so it names an index whenever one can answer the query. */
async function plan(e: Engine, sql: string, params: unknown[] = []): Promise<string> {
  return e.transaction(async (tx) => {
    await tx.query(`SET LOCAL enable_seqscan = off`);
    const r = await tx.query<Record<string, string>>(`EXPLAIN ${sql}`, params);
    return r.rows.map((row) => Object.values(row)[0]).join("\n");
  });
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 211 (${name})`, () => {
  // Value: protects=each batch of the offboarding's reads, the clearing of superseded_by, the connect callback's
  // per-address check and the owner's page lookup having an index that answers them, and 211 reverting and
  // reapplying cleanly; fails_when=an index is missing or its columns no longer match the query it serves (a batch
  // then reads every row of the source, a deleted fact scans every fact), or the down file leaves an index behind.
  it("adds indexes that answer the queries they were made for, and reverts and reapplies", async () => {
    const db = await open();
    const e = db.storage.engine();
    const present = async () => (await e.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE indexname = ANY($1::text[]) ORDER BY indexname`, [INDEXES],
    )).rows.map((r) => r.indexname);
    try {
      expect(Math.max(...discoverMigrations().map((m) => m.id))).toBe(227);
      expect(await present()).toEqual(INDEXES);

      for (const [table, key, index] of BATCHED) {
        const cols = key.map(([c]) => c).join(", ");
        const after = key.map(([, t], i) => `$${i + 2}::text::${t}`).join(", ");
        const sql = `SELECT * FROM ${table} WHERE (source_id = $1) AND (${cols}) > (${after}) ORDER BY ${cols} LIMIT 5000`;
        expect(await plan(e, sql, ["s", ...key.map(([, t]) => (t === "text" ? "a" : "1"))])).toContain(index);
      }
      expect(await plan(e,
        `SELECT * FROM derived_origins WHERE (origin_source_id = $1) AND (row_kind, row_id) > ($2::text::text, $3::text::text) ORDER BY row_kind, row_id LIMIT 5000`,
        ["s", "fact", "1"])).toContain("derived_origins_origin_key_idx");
      expect(await plan(e, `SELECT 1 FROM entity_facts WHERE superseded_by = $1`, [7])).toContain("entity_facts_superseded_by_idx");
      expect(await plan(e,
        `SELECT 1 FROM connector_accounts WHERE provider = $1 AND lower(btrim(account_label)) = lower(btrim($2)) AND source_id <> $3`,
        ["google", "a@example.test", "s"])).toContain("connector_accounts_provider_label_idx");
      expect(await plan(e,
        `SELECT p.slug, p.source_id FROM pages p
          WHERE p.deleted_at IS NULL AND lower(btrim(p.type)) = 'person'
            AND (lower(btrim(p.compiled_truth->>'email')) = ANY($1::text[])
                 OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(
                              CASE WHEN jsonb_typeof(p.compiled_truth->'emails') = 'array' THEN p.compiled_truth->'emails' ELSE '[]'::jsonb END) e
                             WHERE lower(btrim(e)) = ANY($1::text[])))
          ORDER BY p.slug, p.source_id LIMIT 50`,
        [["a@example.test"]])).toContain("pages_live_person_idx");

      // One open offboarding job per member; a finished one does not count.
      const job = (id: string, status: string) => e.query(
        `INSERT INTO jobs (id, kind, payload, status) VALUES ($1, 'member_offboard', '{"member_id": "alice"}'::jsonb, $2)`, [id, status]);
      await job("00000000-0000-4000-8000-0000000000a1", "succeeded");
      await job("00000000-0000-4000-8000-0000000000a2", "pending");
      await expect(job("00000000-0000-4000-8000-0000000000a3", "pending")).rejects.toThrow();
      await e.query(`INSERT INTO member_offboard_operations (operation_id, member_id, result) VALUES ('op', 'alice', '{}'::jsonb)`);
      await expect(e.query(`INSERT INTO member_offboard_operations (operation_id, member_id, result) VALUES ('op', 'alice', '{}'::jsonb)`)).rejects.toThrow();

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
      expect(await present()).toEqual([]);
      await expect(e.query(`SELECT 1 FROM member_offboard_operations`)).rejects.toThrow();
      expect((await runMigrationsSwitched(e)).applied.map((m) => m.id)).toEqual([211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227]);
      expect(await present()).toEqual(INDEXES);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally { await db.close(); }
  });
});
