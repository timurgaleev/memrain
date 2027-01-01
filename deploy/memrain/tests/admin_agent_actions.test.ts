/**
 * The admin routes behind "What apps may do": rules, recent actions and agent-written skills.
 * Value: protects=what an app may do alone is changed by the owner with a fresh passkey, and a reported figure counts
 * as confirmed only when the owner saw it; fails_when=a stolen session adds or removes a rule, puts a skill live or
 * frees a spending limit, a page repeats or drops an action, or minutes nobody saw are confirmed; why_new=the first
 * routes for these tables; seam=sessionFresh
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { checkPolicy, logAction, type LedgerCaller } from "../src/core/actions/ledger.ts";
import { manageSkill, servedBrainSkills } from "../src/core/skills-store/store.ts";
import { handleAdminApi, type AdminApiDeps } from "../src/http/admin-api.ts";
import type { Storage } from "../src/core/storage.ts";

setDefaultTimeout(60_000);

const ORIGIN = "https://brain.example.test";
const AGENT: LedgerCaller = { principal: "pat:app", member: null, owner: false, readSources: undefined, writeSource: "default" };
const skillText = (name: string, extra = "") => `---\nname: ${name}\ndescription: |\n  A test procedure for ${name}.\ntriggers:\n  - "run the ${name} routine"\ntools:\n  - search\nmutating: false\n---\n\n# ${name}\n\n1. Call search with the user's words.\n${extra}\n`;
type Json = Record<string, any>;

function client(storage: Storage, fresh = true) {
  const deps: AdminApiDeps = { storage, publicUrl: ORIGIN, requireAdmin: () => true, sessionCooldown: () => null, sessionFresh: async () => fresh };
  return async (path: string, body?: unknown): Promise<{ status: number; body: Json }> => {
    const req = new Request(`${ORIGIN}/admin/api/agent-actions${path}`, body === undefined ? {} : { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body) });
    const res = await handleAdminApi(req, new URL(req.url), deps);
    if (!res) throw new Error(`route not handled: ${path}`);
    return { status: res.status, body: await res.json() as Json };
  };
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`what apps may do, admin routes (${name})`, () => {
  it("puts a ready set in place, adds a rule beside it and says what it replaced, and removes one", async () => {
    const db = await open();
    const api = client(db.storage);
    try {
      expect((await api("/rules")).body).toMatchObject({ rules: [], set: null, sets: [{ name: "ask-first" }, { name: "draft-only" }, { name: "only-me" }] });
      expect((await api("/rules/set", { name: "no-such-set" })).status).toBe(404);
      expect((await api("/rules/set", { name: "draft-only" })).status).toBe(200);
      const placed = (await api("/rules")).body;
      expect(placed.set).toEqual({ name: "draft-only", complete: true });
      expect(placed.rules.map((r: Json) => [r.verb, r.decision, r.from_set]).sort()).toEqual([["any", "ask", true], ["call", "deny", true], ["publish", "deny", true], ["send", "deny", true], ["spend", "deny", true]]);
      const added = (await api("/rules", { verb: "spend", decision: "allow", currency: "eur", max_amount: 20, budget_window: "month", budget_amount: 100, enforce: true, without_asking: true, note: "small things" })).body;
      expect(added.rule).toMatchObject({ verb: "spend", decision: "allow", currency: "EUR", max_amount: 20, budget_amount: 100, enforce: true, approval: "none" });
      expect(added.replaced.map((r: Json) => [r.verb, r.decision])).toEqual([["spend", "deny"]]);
      expect((await api("/rules")).body.set).toEqual({ name: "draft-only", complete: false });
      expect((await checkPolicy(db.storage.engine(), null, { verb: "spend", amount: { value: 5, currency: "EUR" } })).decision).toBe("allow");
      expect((await api(`/rules/${added.rule.id}/remove`, {})).status).toBe(200);
      expect((await api(`/rules/${added.rule.id}/remove`, {})).status).toBe(404);
      // A rule that would never decide says which one comes first.
      expect((await api("/rules", { verb: "send", decision: "allow", recipient: "self" })).body.silenced_by).toBeNull();
      for (const bad of [
        { verb: "fly", decision: "ask" }, { verb: "send", decision: "maybe" }, { verb: "send", decision: "allow", recipient: "boss" }, { verb: "spend", decision: "allow", max_amount: 5 },
        { verb: "spend", decision: "allow", currency: "USD", max_amount: -1 }, { verb: "spend", decision: "allow", currency: "USD", budget_amount: 5 }, { verb: "send", decision: "ask", without_asking: true },
        { verb: "send", decision: "ask", merchant: "x".repeat(201) }, { verb: "send", decision: "ask", note: "x".repeat(301) }, null,
      ]) expect([(await api("/rules", bad)).status, bad]).toEqual([400, bad]);
    } finally {
      await db.close();
    }
  });

  it("refuses every change that lets an app do more without a fresh passkey, and keeps reading and turning off open", async () => {
    const db = await open();
    const e = db.storage.engine();
    const stolen = client(db.storage, false);
    const api = client(db.storage);
    const owner = { principal: "pat:app", member: null, owner: true, knownNames: async () => [] };
    try {
      const rule = (await api("/rules", { verb: "spend", decision: "allow", currency: "USD", budget_window: "month", budget_amount: 50, enforce: true })).body.rule.id as number;
      await manageSkill(e, owner, { action: "draft", name: "weekly-sum", body: skillText("weekly-sum") });
      const spent = (await logAction(e, AGENT, { verb: "spend", summary: "a chair", spent: 50, currency: "USD", estimated: true })).action_id as string;
      await logAction(e, AGENT, { verb: "spend", action_id: spent, status: "reversed" });
      for (const [path, body] of [["/rules", { verb: "spend", decision: "allow" }], [`/rules/${rule}/remove`, {}], ["/rules/set", { name: "only-me" }], ["/skills/weekly-sum/enable", { version: 1 }], ["/skills/weekly-sum/rollback", {}], [`/actions/${spent}/confirm`, { undone: true }]] as const) {
        expect([path, await stolen(path, body)]).toEqual([path, { status: 403, body: { error: "reauth_required" } }]);
      }
      const left = async () => (await checkPolicy(e, null, { verb: "spend" })).budgets[0]!.left;
      expect(await left()).toBe(0);
      // The page showed the purchase, and the app undid it since: that is not a yes to the undo.
      expect((await api(`/actions/${spent}/confirm`, {})).status).toBe(409);
      expect(await left()).toBe(0);
      expect((await api(`/actions/${spent}/confirm`, { undone: true })).status).toBe(200);
      expect(await left()).toBe(50);
      // A correction that lowers a counted amount frees as much as an undo, and the page says so before.
      const chair = (await logAction(e, AGENT, { verb: "spend", summary: "a table", spent: 50, currency: "USD", estimated: true })).action_id as string;
      const fixed = (await logAction(e, AGENT, { verb: "spend", summary: "it was free", supersedes: chair, spent: 0, currency: "USD", estimated: true })).action_id as string;
      const shown = async () => (await api("/actions?q=free")).body.actions[0].corrects;
      expect(await shown()).toEqual({ spent: 50, currency: "USD" });
      expect(await stolen(`/actions/${fixed}/confirm`, {})).toEqual({ status: 403, body: { error: "reauth_required" } });
      expect(await left()).toBe(0);
      expect((await api(`/actions/${fixed}/confirm`, {})).status).toBe(200);
      expect([await left(), await shown()]).toEqual([50, null]);
      // One that raises the amount frees nothing.
      const small = (await logAction(e, AGENT, { verb: "spend", summary: "a lamp", spent: 10, currency: "USD", estimated: true })).action_id as string;
      const more = (await logAction(e, AGENT, { verb: "spend", summary: "a lamp and bulbs", supersedes: small, spent: 15, currency: "USD", estimated: true })).action_id as string;
      expect((await stolen(`/actions/${more}/confirm`, {})).status).toBe(200);
      expect((await stolen("/rules")).status).toBe(200);
      // The check is local and free; what it finds does not put the skill live.
      expect((await stolen("/skills/weekly-sum/check", { version: 1 })).body.state).toBe("checked");
      expect((await api("/skills/weekly-sum/enable", { version: 1 })).status).toBe(200);
      expect((await stolen("/skills/weekly-sum/retire", {})).status).toBe(200);
      const done = (await logAction(e, AGENT, { verb: "send", summary: "a mail", minutes_saved: 5 })).action_id as string;
      expect((await stolen(`/actions/${done}/confirm`, { minutes: 5 })).status).toBe(200);
    } finally {
      await db.close();
    }
  });

  it("lists the actions newest first, by word and page by page, and confirms minutes only by the number shown", async () => {
    const db = await open();
    const e = db.storage.engine();
    const api = client(db.storage);
    try {
      expect((await api("/actions")).body).toEqual({ actions: [], next_cursor: null, any: false });
      for (let i = 0; i < 5; i++) await logAction(e, AGENT, { verb: "send", summary: `mail ${i}`, counterparty: i === 3 ? "Acme 100%" : "Shop", minutes_saved: 10 + i, harness: "desk-app" });
      await e.query("UPDATE agent_actions SET happened_at = date_trunc('second', now())");
      const seen: string[] = [];
      let cursor: string | null = "";
      while (cursor !== null) {
        const page: Json = (await api(`/actions?limit=2${cursor === "" ? "" : `&cursor=${cursor}`}`)).body;
        seen.push(...page.actions.map((a: Json) => a.summary));
        cursor = page.next_cursor;
      }
      expect(seen).toEqual(["mail 4", "mail 3", "mail 2", "mail 1", "mail 0"]);
      const hit = (await api("/actions?q=acme%20100%25")).body;
      expect(hit.actions.map((a: Json) => [a.summary, a.harness, a.minutes_saved, a.minutes_confirmed])).toEqual([["mail 3", "desk-app", 13, false]]);
      expect((await api("/actions?q=nothing")).body).toEqual({ actions: [], next_cursor: null, any: true });
      const id = hit.actions[0].action_id as string;
      expect((await api(`/actions/${id}/confirm`, { minutes: 12 })).status).toBe(409);
      expect((await api(`/actions/${id}/confirm`, {})).status).toBe(409);
      expect((await api(`/actions/${id}/confirm`, { minutes: 13 })).status).toBe(200);
      expect((await api("/actions?q=acme")).body.actions[0]).toMatchObject({ minutes_confirmed: true });
      for (const path of ["/actions?limit=0", "/actions?limit=501", "/actions?cursor=act_nothing"]) expect([path, (await api(path)).status]).toEqual([path, 400]);
      expect((await api("/actions/act_000000000000000000000000/confirm", { minutes: 1 })).status).toBe(404);
    } finally {
      await db.close();
    }
  });

  it("shows a skill's text and report, puts the version that was read live, goes back, and turns it off and on again", async () => {
    const db = await open();
    const e = db.storage.engine();
    const api = client(db.storage);
    const agent = { principal: "pat:app", member: null, owner: true, knownNames: async () => [] };
    const draft = (name: string, extra = "") => manageSkill(e, agent, { action: "draft", name, body: skillText(name, extra) });
    const row = async () => ((await api("/skills?q=weekly")).body.skills as Json[])[0]!;
    const live = async () => (await servedBrainSkills(e, { member: null, owner: true })).map((s) => s.version);
    try {
      expect((await api("/skills")).body).toEqual({ skills: [], next_cursor: null, any: false });
      await draft("weekly-sum");
      await draft("another-one");
      expect(await row()).toMatchObject({ name: "weekly-sum", description: "A test procedure for weekly-sum.", live: null, latest: { version: 1, state: "draft" }, waiting: false, can_undo: false });
      expect((await api("/skills/weekly-sum/enable", { version: 1 })).status).toBe(409);
      expect((await api("/skills/weekly-sum/check", { version: 1 })).body.state).toBe("checked");
      // What waits for the owner comes first, whatever its name.
      expect((await api("/skills")).body.skills.map((s: Json) => [s.name, s.waiting])).toEqual([["weekly-sum", true], ["another-one", false]]);
      const first = (await api("/skills?limit=1")).body;
      expect((await api(`/skills?limit=1&cursor=${first.next_cursor}`)).body.skills.map((s: Json) => s.name)).toEqual(["another-one"]);
      const read = (await api("/skills/weekly-sum")).body;
      expect([read.version, read.state, read.body.includes("Call search"), read.report.ok, read.versions.length]).toEqual([1, "checked", true, true, 1]);
      // The version is the one on the screen: one an app adds meanwhile never goes live by default.
      await draft("weekly-sum", "2. More.");
      expect((await api("/skills/weekly-sum/enable", {})).status).toBe(400);
      expect((await api("/skills/weekly-sum/enable", { version: 1 })).status).toBe(200);
      expect(await live()).toEqual([1]);
      expect((await api("/skills/weekly-sum?version=2")).body.body).toContain("2. More.");
      await api("/skills/weekly-sum/check", { version: 2 });
      await api("/skills/weekly-sum/enable", { version: 2 });
      expect(await row()).toMatchObject({ live: 2, waiting: false, can_undo: true });
      expect((await api("/skills/weekly-sum/rollback", {})).status).toBe(200);
      expect(await live()).toEqual([1]);
      expect(await row()).toMatchObject({ live: 1, waiting: false, can_undo: false });
      expect((await api("/skills/weekly-sum/retire", {})).status).toBe(200);
      expect(await live()).toEqual([]);
      expect((await api("/skills/weekly-sum/rollback", {})).status).toBe(409);
      // Turned off by mistake: the owner can put the same version back.
      expect((await api("/skills/weekly-sum/enable", { version: 1 })).status).toBe(200);
      expect(await live()).toEqual([1]);
      expect([(await api("/skills/none-here")).status, (await api("/skills/none-here/retire", {})).status]).toEqual([404, 404]);
    } finally {
      await db.close();
    }
  });
});
