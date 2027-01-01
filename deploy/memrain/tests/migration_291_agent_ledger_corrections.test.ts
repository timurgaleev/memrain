/**
 * Migrations 290 and 291 (an allow that asks each time; a ledger that can be retried, corrected and confirmed): rules and
 * actions from before answer and count as they did, and a step back neither lets an agent act on its own where it asked
 * nor counts a refund as spent again.
 * Value: protects=an update or a step back changes no rule's answer towards looser and no total; fails_when=an old allow
 * starts to ask, confirmed minutes turn into an estimate (or an estimate into confirmed ones), or the undo leaves a
 * reversed action the old code refuses or counts, or frees budget for a refund only the app reported; why_new=new columns on both tables; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { discoverMigrations, revertMigration, runMigrations } from "../src/core/migrate.ts";
import { addRule, decide, readRules } from "../src/core/actions/policy.ts";
import { confirmAction, ledgerTotals, logAction, type LedgerCaller } from "../src/core/actions/ledger.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";

setDefaultTimeout(60_000);

const caller: LedgerCaller = { principal: "pat:1", member: null, owner: true, readSources: undefined, writeSource: "default" };
const day = () => new Date(Date.now() - 86_400_000);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migrations 290 and 291 (${name})`, () => {
  it("leave every rule and total as it was, both ways", async () => {
    const db = await open();
    const e = db.storage.engine();
    const back = async () => { await revertLaterThan(e, 290); await revertMigration(e, 290); };
    try {
      await back();
      await e.query(`INSERT INTO agent_policy_rules (verb, decision, currency, max_amount, created_by) VALUES ('spend', 'allow', 'USD', 50, 't')`);
      await e.query(`INSERT INTO agent_actions (action_id, request_id, principal, source_id, verb, status, summary, currency, spent, claim_basis, minutes_saved) VALUES
        ('act_' || repeat('a', 24), 'req-0000001', 'pat:1', 'default', 'spend', 'done', 'ink', 'USD', 12.5, 'confirmed', 600),
        ('act_' || repeat('b', 24), NULL, 'pat:1', 'default', 'send', 'done', 'mail', NULL, NULL, 'estimated', 5)`);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(290));
      const old = decide(await readRules(e, null), { verb: "spend", amount: { value: 50, currency: "USD" } });
      expect([old.decision, old.requires_approval]).toEqual(["allow", false]);
      const t = await ledgerTotals(e, caller, day());
      expect([t.actions, t.minutes_saved, t.money]).toEqual([2, { confirmed: 600, estimated: 5 }, [{ currency: "USD", spent: { confirmed: 12.5 }, saved: {} }]]);
      // A release from before adds a rule without the column: it keeps the meaning it has there.
      await e.query(`INSERT INTO agent_policy_rules (verb, decision, created_by) VALUES ('cancel', 'allow', 't')`);
      expect(decide(await readRules(e, null), { verb: "cancel" }).requires_approval).toBe(false);

      const blank = { merchant: null, recipient: null, currency: null, max_amount: null, budget_window: null, budget_amount: null, enforce: false, member_id: null } as const;
      const asks = await addRule(e, { ...blank, verb: "sign_up", decision: "allow", approval: "default" }, "t");
      const sends = await addRule(e, { ...blank, verb: "send", decision: "allow", approval: "default" }, "t");
      await logAction(e, caller, { verb: "spend", action_id: `act_${"a".repeat(24)}`, status: "reversed" });
      await confirmAction(e, `act_${"a".repeat(24)}`, undefined, "reversed");
      await logAction(e, caller, { verb: "send", summary: "mail, again", supersedes: `act_${"b".repeat(24)}` });
      await back();
      const rules = (await e.query<{ id: number; decision: string }>("SELECT id::int AS id, decision FROM agent_policy_rules ORDER BY id")).rows;
      expect(rules.map((r) => r.decision)).toEqual(["allow", "allow", "ask", "allow"]);
      expect(rules.slice(2).map((r) => r.id)).toEqual([asks.id, sends.id]);
      expect((await e.query("SELECT summary, status FROM agent_actions ORDER BY id")).rows).toEqual([
        { summary: "ink", status: "cancelled" }, { summary: "mail", status: "cancelled" }, { summary: "mail, again", status: "done" },
      ]);
      await runMigrations(e);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });

  it("a step back waits for the owner where it would free budget, and names the actions", async () => {
    const db = await open();
    const e = db.storage.engine();
    const back = () => revertMigration(e, 291);
    const buy = async (spent: number) => (await logAction(e, caller, { verb: "spend", summary: "a chair", spent, currency: "USD", estimated: true })).action_id as string;
    const correct = async (supersedes: string, spent: number) => (await logAction(e, caller, { verb: "spend", summary: "a chair, corrected", supersedes, spent, currency: "USD", estimated: true })).action_id as string;
    const old = async () => (await e.query<{ n: number }>("SELECT COALESCE(sum(spent) FILTER (WHERE status = 'done'), 0)::float8 AS n FROM agent_actions")).rows[0]!.n;
    try {
      await revertLaterThan(e, 291);
      const refund = await buy(100);
      await logAction(e, caller, { verb: "spend", action_id: refund, status: "reversed" });
      const lower = await correct(await buy(50), 1);
      const higher = await correct(await buy(10), 30);
      const typo = await correct(await buy(20), 2);
      const again = await correct(typo, 20);
      // One from before this month is in no budget any more, so it holds nothing up.
      const past = await buy(70);
      await logAction(e, caller, { verb: "spend", action_id: past, status: "reversed" });
      await e.query("UPDATE agent_actions SET happened_at = now() - interval '40 days' WHERE action_id = $1", [past]);
      const why = await back().then(() => "", (x: Error) => x.message);
      for (const id of [refund, lower]) expect(why).toContain(id);
      for (const id of [higher, typo, again, past]) expect(why).not.toContain(id);
      await confirmAction(e, refund, undefined, "reversed");
      await expect(back()).rejects.toThrow(lower);
      await confirmAction(e, lower);
      await back();
      expect(await old()).toBe(51);
    } finally {
      await db.close();
    }
  });

  it.skipIf(name !== "Postgres")("a refund that is being saved when the step back starts is seen by it", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await revertLaterThan(e, 291);
      const id = (await logAction(e, caller, { verb: "spend", summary: "a chair", spent: 90, currency: "USD", estimated: true })).action_id as string;
      const [written, save] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const refund = e.transaction(async (tx) => {
        await tx.query("UPDATE agent_actions SET status = 'reversed' WHERE action_id = $1", [id]);
        written.resolve();
        await save.promise;
      });
      await written.promise;
      const down = revertMigration(e, 291).then(() => "", (x: Error) => x.message);
      await Bun.sleep(1_000);
      save.resolve();
      await refund;
      expect(await down).toContain(id);
    } finally {
      await db.close();
    }
  });

  it("minutes the owner never confirmed stay an estimate through a second run and a step back and forth", async () => {
    const db = await open();
    const e = db.storage.engine();
    const minutes = async () => (await ledgerTotals(e, caller, day())).minutes_saved;
    try {
      await revertLaterThan(e, 291);
      const log = async (minutes_saved: number) => (await logAction(e, caller, { verb: "cancel", summary: "a trial", saved: 9, saved_period: "monthly", currency: "USD", estimated: true, minutes_saved })).action_id as string;
      await confirmAction(e, await log(120));
      await confirmAction(e, await log(30), 30);
      // Minutes alone, one confirmed and one not.
      const alone = async (minutes_saved: number) => (await logAction(e, caller, { verb: "send", summary: "a letter", minutes_saved })).action_id as string;
      await confirmAction(e, await alone(7), 7);
      await alone(5);
      const all = { confirmed: 37, estimated: 125 };
      expect(await minutes()).toEqual(all);
      const up = discoverMigrations().find((m) => m.id === 291)!.sql;
      await e.exec(up);
      await e.exec(up);
      expect(await minutes()).toEqual(all);
      await revertMigration(e, 291);
      await runMigrations(e);
      expect(await minutes()).toEqual(all);
    } finally {
      await db.close();
    }
  });
});
