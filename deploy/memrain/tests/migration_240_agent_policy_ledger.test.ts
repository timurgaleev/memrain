/**
 * Migration 240 (agent_policy_rules, agent_actions): rules and actions take
 * only known values, a hold always has an amount and an expiry, money always
 * a currency, actions go with their source, and the down drops both tables
 * when it is the latest migration.
 * Value: protects=a budget hold can never lack its amount or expiry and a request id replays once per principal;
 * fails_when=an unknown decision, verb shape or status is stored, a hold without expiry or money without currency
 * is accepted, an action outlives its source, or the down is not reversible; why_new=new tables; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const has = async (e: Engine, t: string) => (await e.query<{ t: string | null }>(`SELECT to_regclass($1)::text AS t`, [t])).rows[0]!.t !== null;
const ACT = `INSERT INTO agent_actions (action_id, request_id, principal, source_id, verb, status, summary, currency, spent, hold_amount, hold_expires_at)
             VALUES ($1, $2, 'p', $3, 'spend', $4, 's', $5, $6, $7, $8)`;
const id = (n: number) => `act_${n.toString(16).padStart(24, "0")}`;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 240 (${name})`, () => {
  it("checks rules and actions; actions go with their source; down and up again", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(`INSERT INTO agent_policy_rules (verb, decision, created_by) VALUES ('spend', 'allow', 't')`);
      await expect(e.query(`INSERT INTO agent_policy_rules (verb, decision, created_by) VALUES ('spend', 'maybe', 't')`)).rejects.toThrow();
      await expect(e.query(`INSERT INTO agent_policy_rules (verb, decision, max_amount, created_by) VALUES ('spend', 'allow', 5, 't')`)).rejects.toThrow();
      await expect(e.query(`INSERT INTO agent_policy_rules (verb, decision, currency, budget_window, created_by) VALUES ('spend', 'allow', 'USD', 'day', 't')`)).rejects.toThrow();
      await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('agents-x', 'other', '/agents-x/')`);
      await e.query(ACT, [id(1), "req-0000001", "agents-x", "done", "USD", 5, null, null]);
      await expect(e.query(ACT, [id(2), "req-0000001", "agents-x", "done", null, null, null, null])).rejects.toThrow();
      await expect(e.query(ACT, [id(3), null, "agents-x", "done", null, 5, null, null])).rejects.toThrow();
      await expect(e.query(ACT, [id(4), null, "agents-x", "reserved", "USD", null, 5, null])).rejects.toThrow();
      await expect(e.query(ACT, [id(5), null, "agents-x", "maybe", null, null, null, null])).rejects.toThrow();
      await expect(e.query(ACT, ["bad-id", null, "agents-x", "done", null, null, null, null])).rejects.toThrow();
      await e.query(ACT, [id(6), null, "agents-x", "reserved", "USD", null, 5, new Date()]);
      await e.query(`DELETE FROM sources WHERE id = 'agents-x'`);
      expect((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM agent_actions`)).rows[0]!.n).toBe(0);

      await revertLaterThan(e, 240);
      await revertMigration(e, 240);
      expect(await has(e, "agent_actions")).toBe(false);
      expect(await has(e, "agent_policy_rules")).toBe(false);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(240));
      expect(await has(e, "agent_actions")).toBe(true);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
