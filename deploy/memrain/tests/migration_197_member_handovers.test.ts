import { describe, expect, it } from "bun:test";
import { runMigrationsSwitched } from "./helpers/collections.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { discoverMigrations, revertMigration, runMigrations } from "../src/core/migrate.ts";
import type { Engine } from "../src/core/engine/interface.ts";

const hasTable = async (e: Engine) => (await e.query<{ n: number }>(
  `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = 'member_handovers'`)).rows[0]!.n === 1;

async function revertDownTo(e: Engine, id: number): Promise<void> {
  for (const later of discoverMigrations().map(m => m.id).filter(m => m >= id).sort((a, b) => b - a)) await revertMigration(e, later);
}

const HASH = "a".repeat(64);
const row = (e: Engine, id: string, policy: string, extra: { recipient?: string; source?: string; group?: string; digest?: string; state?: string } = {}) => e.query(
  `INSERT INTO member_handovers (id, member_id, policy, recipient_member_id, personal_source_id, group_id, plan_hash, applied_digest, state, undone_at, actor, via)
   VALUES ($1, 'alice', $2, $3, $4, $5, $6, $7, $8, CASE WHEN $8 = 'undone' THEN now() END, 'ops', 'cli')`,
  [id, policy, extra.recipient ?? null, extra.source ?? null, extra.group ?? null, HASH, extra.digest ?? null, extra.state ?? "applied"]);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 197 (${name})`, () => {
  // Value: protects=the offboarding record applies on a live brain, rejects an incomplete transfer, keeps one live
  // transfer per source, and its down file refuses while a transfer is applied; fails_when=a check or the
  // unique index is missing, or the down file drops a live transfer record.
  it("adds member_handovers, and reverts and reapplies", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await revertDownTo(e, 197);
      expect(await hasTable(e)).toBe(false);
      expect((await runMigrationsSwitched(e)).applied.map(m => m.id)).toContain(197);

      await e.query(`INSERT INTO members (id) VALUES ('alice'), ('bob')`);
      await row(e, "mh_0000000000000001", "keep", { source: "person-alice" });
      await row(e, "mh_0000000000000002", "erase", { source: "person-alice" });
      // A transfer names its recipient, source, group and digest; keep and erase cannot be undone.
      await expect(row(e, "mh_0000000000000003", "transfer", { source: "person-alice", group: "mh-0000000000000003", digest: "d" })).rejects.toThrow();
      await expect(row(e, "mh_0000000000000003", "keep", { state: "undone" })).rejects.toThrow();
      await expect(row(e, "bad-id", "keep")).rejects.toThrow();
      const transfer = { recipient: "bob", source: "person-alice", group: "mh-0000000000000004", digest: "d" };
      await row(e, "mh_0000000000000004", "transfer", transfer);
      await expect(row(e, "mh_0000000000000005", "transfer", { ...transfer, group: "mh-0000000000000005" })).rejects.toThrow();

      await revertDownTo(e, 198);
      await expect(revertMigration(e, 197)).rejects.toThrow(/applied transfer/);
      expect(await hasTable(e)).toBe(true);
      await e.query(`UPDATE member_handovers SET state = 'undone', undone_at = now() WHERE id = 'mh_0000000000000004'`);
      await revertMigration(e, 197);
      expect(await hasTable(e)).toBe(false);
      await runMigrationsSwitched(e);
      expect(await hasTable(e)).toBe(true);
      expect((await runMigrationsSwitched(e)).applied).toEqual([]);
    } finally { await db.close(); }
  });
});
