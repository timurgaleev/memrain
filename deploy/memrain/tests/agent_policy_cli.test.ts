/**
 * The owner's commands for the agent policy and the ledger, as the brain host runs them: what a new rule replaced and
 * what still answers before it is said, the ready sets leave the owner's own rules in place, and minutes are confirmed
 * by their number.
 * Value: protects=the owner sees what a command changed about what agents may do alone; fails_when=a replaced rule or a
 * rule that never answers is not named, a ready set drops a rule of the owner, or minutes are confirmed unseen;
 * why_new=new output and commands; seam=runAgentActions over a real brain
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { parseArgs } from "../src/cli-args.ts";
import { runAgentActions } from "../src/commands/agent-actions.ts";
import { decide, readRules } from "../src/core/actions/policy.ts";
import { logAction } from "../src/core/actions/ledger.ts";
import type { Storage } from "../src/core/storage.ts";

setDefaultTimeout(60_000);

async function run(storage: Storage, ...line: string[]): Promise<{ code: number; out: string }> {
  const { cmd, positional, values, flags } = parseArgs(line);
  const out: string[] = [];
  const [log, error] = [console.log, console.error];
  console.log = (...a: unknown[]) => { out.push(a.join(" ")); };
  console.error = console.log;
  // A command closes the brain it was given; the test goes on with it.
  storage.close = async () => {};
  try {
    return { code: await runAgentActions({ cmd: cmd as "policy" | "ledger", positional, values, flags, storage }), out: out.join("\n") };
  } finally {
    console.log = log;
    console.error = error;
    delete (storage as Partial<Storage>).close;
  }
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`policy and ledger commands (${name})`, () => {
  it("says what a rule replaced, what answers before it, and whether agents still ask", async () => {
    const db = await open();
    const s = db.storage;
    const e = s.engine();
    try {
      expect((await run(s, "policy", "list")).out).toContain("no rules: each app follows its own approvals");
      await e.query(`INSERT INTO agent_policy_rules (verb, decision, currency, max_amount, created_by) VALUES ('spend', 'allow', 'USD', 200, 't')`);
      const low = (await run(s, "policy", "add", "spend", "allow", "--cap", "50 USD")).out;
      expect(low).toContain("added rule 2: allow spend up to 50 USD, asking you each time");
      expect(low).toContain("It takes the place of rule 1: allow spend up to 200 USD, without asking");
      const free = (await run(s, "policy", "add", "spend", "allow", "--cap", "20 USD", "--without-asking")).out;
      expect(free).toContain("added rule 3: allow spend up to 20 USD, without asking");
      const acme = (await run(s, "policy", "add", "any", "deny", "--merchant", "Acme")).out;
      expect(acme).not.toContain("takes the place");
      const general = (await run(s, "policy", "add", "any", "ask")).out;
      expect(general).toContain("These rules answer before it where both apply: rule 3: allow spend up to 20 USD, without asking; rule 4: deny any at Acme");
      // A plain allow beside the capped one changes nothing, and that is said, now and in the list.
      const plain = (await run(s, "policy", "add", "spend", "allow", "--without-asking")).out;
      expect(plain).toContain("It never decides: rule 3 comes first everywhere. Retire it with memrain policy retire 3 if the new one should count.");
      expect((await run(s, "policy", "list")).out).toContain("never decides: rule 3 comes first");
      // One that asks each time does come first, and the capped rule it silences is named.
      const asks = (await run(s, "policy", "add", "spend", "allow")).out;
      expect(asks).toContain("It takes the place of rule 6");
      expect(asks).toContain("no longer decide anything, because the new one comes first: rule 3: allow spend up to 20 USD");
      expect((await run(s, "policy", "add", "send", "deny", "--without-asking")).code).toBe(1);
      const json = JSON.parse((await run(s, "policy", "add", "send", "ask", "--json")).out);
      expect(json).toMatchObject({ ok: true, rule_id: 8, replaced: [], answers_first: [4], decides: true });
    } finally {
      await db.close();
    }
  });

  it("puts a ready set in place, changes sets, and keeps every rule the owner wrote", async () => {
    const db = await open();
    const s = db.storage;
    const e = s.engine();
    const says = async (verb: "send" | "spend" | "book", to?: "self") => decide(await readRules(e, null), { verb, ...(to ? { to } : {}) }).decision;
    try {
      expect((await run(s, "policy", "preset")).out).toContain("draft-only");
      expect((await run(s, "policy", "preset", "nope")).code).toBe(1);
      await run(s, "policy", "add", "send", "allow");
      expect((await run(s, "policy", "preset", "draft-only")).code).toBe(0);
      // Of the set's rule and the owner's about the same thing the stricter one answers.
      expect([await says("send"), await says("spend"), await says("book")]).toEqual(["deny", "deny", "ask"]);
      await run(s, "policy", "preset", "draft-only");
      const count = (await readRules(e, null)).length;
      await run(s, "policy", "preset", "ask-first");
      expect([await says("send"), await says("spend"), await says("book")]).toEqual(["allow", "ask", "ask"]);
      expect(count).toBeGreaterThan((await readRules(e, null)).length);
      await run(s, "policy", "preset", "only-me");
      expect([await says("book", "self"), await says("book")]).toEqual(["allow", "ask"]);
      expect((await e.query("SELECT 1 FROM agent_policy_rules WHERE retired_at IS NULL AND created_by = 'host-cli'")).rows.length).toBe(1);
    } finally {
      await db.close();
    }
  });

  it("confirms what the owner saw: a purchase an app has since called undone needs its own word", async () => {
    const db = await open();
    const s = db.storage;
    const me = { principal: "pat:1", member: null, owner: true, readSources: undefined, writeSource: "default" } as const;
    const basis = async (id: string) => (await s.engine().query<{ b: string }>("SELECT claim_basis AS b FROM agent_actions WHERE action_id = $1", [id])).rows[0]!.b;
    try {
      const id = (await logAction(s.engine(), me, { verb: "spend", summary: "a chair", spent: 90, currency: "USD", estimated: true })).action_id as string;
      expect((await run(s, "ledger", "confirm", id, "--undone")).code).toBe(1);
      await logAction(s.engine(), me, { verb: "spend", action_id: id, status: "reversed" });
      const plain = await run(s, "ledger", "confirm", id);
      expect([plain.code, await basis(id)]).toEqual([1, "estimated"]);
      expect(plain.out).toContain(`memrain ledger confirm ${id} --undone`);
      expect((await run(s, "ledger", "confirm", id, "--undone")).out).toContain("confirmed as undone: spent 90 USD");
      expect(await basis(id)).toBe("confirmed");
    } finally {
      await db.close();
    }
  });

  it("confirms minutes by their number and reads the ledger by counterparty", async () => {
    const db = await open();
    const s = db.storage;
    try {
      const me = { principal: "pat:1", member: null, owner: true, readSources: undefined, writeSource: "default" } as const;
      const id = (await logAction(s.engine(), me, { verb: "cancel", summary: "a trial", counterparty: "Acme", saved: 9, saved_period: "monthly", currency: "USD", estimated: true, minutes_saved: 90 })).action_id as string;
      const amount = (await run(s, "ledger", "confirm", id)).out;
      expect(amount).toContain("confirmed: saved 9 USD monthly");
      expect(amount).toContain(`The 90 minutes stay an estimate. To confirm them: memrain ledger confirm ${id} --minutes 90`);
      expect((await run(s, "ledger", "confirm", id, "--minutes", "60")).code).toBe(1);
      expect((await run(s, "ledger", "confirm", id, "--minutes", "90")).out).toContain("90 minutes");
      expect(JSON.parse((await run(s, "ledger", "--counterparty", "acme", "--json")).out).actions).toBe(1);
      expect((await run(s, "ledger", "--entries", "--counterparty", "other")).out).toBe("no actions");
    } finally {
      await db.close();
    }
  });
});
