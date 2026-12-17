/**
 * Migration 222: a transfer no longer names a group (core/member-handover.ts
 * moves the source into the recipient's personal collection). Its down file
 * puts the old CHECK back and refuses while a transfer without a group exists.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { discoverMigrations, revertMigration, runMigrations } from "../src/core/migrate.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const HASH = "a".repeat(64);

const transferRow = (e: Engine, id: string, group: string | null) => e.query(
  `INSERT INTO member_handovers (id, member_id, policy, recipient_member_id, personal_source_id, group_id, plan_hash, applied_digest, actor, via)
   VALUES ($1, 'alice', 'transfer', 'bob', 'person-alice', $2, $3, $3, 'ops', 'cli')`,
  [id, group, HASH],
);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 222 (${name})`, () => {
  // Value: protects=222 lets a transfer name no group and its down puts the old CHECK back only when no such transfer
  // exists; fails_when=a groupless transfer is refused after 222, the down drops one silently, or the old CHECK is not
  // back after the down.
  it("allows a transfer without a group, and its down refuses while one exists", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      expect(Math.max(...discoverMigrations().map((m) => m.id))).toBe(227);
      await e.query(`INSERT INTO members (id) VALUES ('alice'), ('bob')`);
      await transferRow(e, "mh_00000000000000a1", null);
      // Still complete: a transfer names its source and digest.
      await expect(e.query(
        `INSERT INTO member_handovers (id, member_id, policy, recipient_member_id, personal_source_id, plan_hash, actor, via)
         VALUES ('mh_00000000000000a2', 'alice', 'transfer', 'bob', 'person-alice', $1, 'ops', 'cli')`, [HASH],
      )).rejects.toThrow();

      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      await revertMigration(e, 223);
      await expect(revertMigration(e, 222)).rejects.toThrow(/name no group/);
      expect((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM member_handovers`)).rows[0]!.n).toBe(1);

      await e.query(`DELETE FROM member_handovers`);
      await revertMigration(e, 222);
      await expect(transferRow(e, "mh_00000000000000a3", null)).rejects.toThrow();
      await transferRow(e, "mh_00000000000000a4", "mh-0123456789abcdef");

      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual([222, 223, 224, 225, 226, 227]);
      // One live transfer per source: the old row goes before the new one lands.
      await e.query(`DELETE FROM member_handovers`);
      await transferRow(e, "mh_00000000000000a5", null);
    } finally {
      await db.close();
    }
  });
});
