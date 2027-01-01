// "What apps may do", against a small copy of its routes (http/admin-agent-actions.ts) that keeps its state.
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Page } from "playwright";
import type { AgentAction, AgentRule, SkillRow, SkillText } from "../src/lib/agent-rules.ts";
import { PASSKEY } from "./ui-states.ts";

type Check = (name: string, view: string, body: (page: Page) => Promise<void>) => Promise<void>;

const AT = "2026-11-09T09:00:00Z";
const rule = (id: number, over: Partial<AgentRule>): AgentRule => ({
  id, verb: "send", decision: "ask", merchant: null, recipient: null, currency: null, max_amount: null, budget_window: null, budget_amount: null, enforce: false, approval: "default",
  note: null, from_set: false, silenced_by: null, ...over,
});
const action = (n: number, over: Partial<AgentAction> = {}): AgentAction => ({
  action_id: `act_${n}`, verb: "send", status: "done", summary: `Sent letter ${n}`, counterparty: null, harness: "claude", currency: null, spent: null, saved: null, saved_period: null,
  claim_basis: "estimated", minutes_saved: 5, minutes_confirmed: false, superseded_by: null, hold_amount: null, happened_at: AT, ...over,
});
const skill = (name: string, over: Partial<SkillRow> = {}): SkillRow => ({
  name, description: `How to do the ${name}`, live: null, latest: { version: 1, state: "checked", at: AT }, waiting: true, can_undo: false, ...over,
});
const textOf = (s: SkillRow): SkillText => ({
  name: s.name, version: s.latest.version, state: s.live === null ? s.latest.state : "enabled", body: `---\nname: ${s.name}\n---\n\n# ${s.name}\n\n<b>Not bold</b>: read the invoices of the week.\n`,
  report: { ok: true, errors: [], warnings: [{ rule: "private-name", detail: "names 1 person", line: 7 }], private_names: ["Acme"] }, versions: [{ version: s.latest.version, state: s.latest.state, at: AT }],
});

interface State { rules: AgentRule[]; set: { name: string; complete: boolean } | null; actions: AgentAction[]; skills: SkillRow[] }
const empty = (): State => ({ rules: [], set: null, actions: [], skills: [] });
const used = (): State => ({
  rules: [
    rule(1, { verb: "any", from_set: true }),
    rule(2, { verb: "spend", decision: "allow", merchant: "Acme", currency: "EUR", max_amount: 20, budget_window: "month", budget_amount: 100, note: "Only office supplies" }),
    rule(3, { decision: "deny" }),
  ],
  set: { name: "ask-first", complete: true },
  actions: [
    action(100, { verb: "spend", summary: "Paid for paper", counterparty: "Acme", currency: "EUR", spent: 18.5, minutes_saved: 15 }),
    action(99, { verb: "spend", status: "reversed", summary: "Sent the paper back", currency: "EUR", spent: 18.5, minutes_saved: null }),
    ...Array.from({ length: 61 }, (_, i) => action(61 - i, { minutes_confirmed: true })),
  ],
  skills: [skill("weekly-invoices"), skill("travel-plan", { waiting: false, live: 2, latest: { version: 2, state: "enabled", at: AT }, can_undo: true })],
});

/** Answers this page's routes from `st`; a change asks for the passkey once. */
async function serve(page: Page, base: string, st: State): Promise<{ posts: Array<{ path: string; body: Record<string, unknown> }> }> {
  const log: { posts: Array<{ path: string; body: Record<string, unknown> }> } = { posts: [] };
  let fresh = false;
  await page.addInitScript(PASSKEY);
  await page.route("**/admin/api/passkey/reauth/*", (r) => {
    if (r.request().url().endsWith("/verify")) fresh = true;
    return r.fulfill({ json: { ok: true, optionsJSON: { challenge: "AQID", allowCredentials: [], userVerification: "required" } } });
  });
  await page.route((u) => u.pathname.startsWith(`${base}/`), async (r) => {
    const url = new URL(r.request().url());
    const path = url.pathname.slice(base.length);
    const q = (url.searchParams.get("q") ?? "").toLowerCase();
    const from = Number(url.searchParams.get("cursor") ?? 0);
    const cut = <T>(all: T[], text: (x: T) => string) => {
      const hit = all.filter((x) => text(x).toLowerCase().includes(q));
      return { items: hit.slice(from, from + 50), next_cursor: hit.length > from + 50 ? String(from + 50) : null, any: all.length > 0 };
    };
    if (r.request().method() === "GET") {
      if (path === "/rules") return r.fulfill({ json: { rules: st.rules, set: st.set } });
      if (path === "/actions") { const { items, ...rest } = cut(st.actions, (a) => a.summary); return r.fulfill({ json: { actions: items, ...rest } }); }
      if (path === "/skills") { const { items, ...rest } = cut(st.skills, (s) => s.name); return r.fulfill({ json: { skills: items, ...rest } }); }
      const one = st.skills.find((s) => path === `/skills/${s.name}`);
      return one ? r.fulfill({ json: textOf(one) }) : r.fulfill({ status: 404, json: { error: "not_found" } });
    }
    const body = JSON.parse(r.request().postData() ?? "{}") as Record<string, unknown>;
    if (!fresh && !path.endsWith("/retire") && !(path.endsWith("/confirm") && !body["undone"])) return r.fulfill({ status: 403, json: { error: "reauth_required" } });
    log.posts.push({ path, body });
    const removed = /^\/rules\/(\d+)\/remove$/.exec(path);
    if (removed) { st.rules = st.rules.filter((x) => x.id !== Number(removed[1])); return r.fulfill({ json: { removed: Number(removed[1]) } }); }
    if (path === "/rules/set") { st.set = { name: String(body["name"]), complete: true }; return r.fulfill({ json: { rules: [], retired: 1 } }); }
    if (path === "/rules") {
      const made = rule(9, { ...body, approval: body["without_asking"] === true ? "none" : "default" } as Partial<AgentRule>);
      st.rules = [...st.rules.filter((x) => x.id !== 2), made];
      return r.fulfill({ json: { rule: made, replaced: [], silenced_by: null, silences: [] } });
    }
    const confirmed = st.actions.find((a) => path === `/actions/${a.action_id}/confirm`);
    if (confirmed) { Object.assign(confirmed, { claim_basis: "confirmed", minutes_confirmed: true }); return r.fulfill({ json: { status: confirmed.status } }); }
    const [, , name, what] = path.split("/");
    const s = st.skills.find((x) => x.name === name);
    if (s && what === "enable") Object.assign(s, { live: s.latest.version, waiting: false });
    if (s && what === "retire") Object.assign(s, { live: null });
    return r.fulfill({ json: { ok: true } });
  });
  await page.reload();
  return log;
}

export async function agentRulesChecks(check: Check, shots: string): Promise<void> {
  const both = async (page: Page, name: string) => {
    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${name}: no sideways scroll at ${width}`);
      if (shots !== "") await page.screenshot({ path: join(shots, `${name}-${width}.png`), fullPage: true });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
  };
  const ADMIN = "/admin/api/agent-actions";
  const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

  await check("What apps may do: a ready-made choice and a rule of one's own are set with the passkey and read back as sentences", "app#agent-rules", async (page) => {
    const { posts } = await serve(page, ADMIN, used());
    await page.getByRole("heading", { name: "What apps may do", level: 1 }).waitFor();
    await page.getByText("Apps may spend money at Acme, up to 20 EUR each time and up to 100 EUR a month. They still ask you each time.").waitFor();
    await page.getByText("In use", { exact: true }).waitFor();
    await both(page, "agent-rules");
    await button(page, "Use Only prepare").click();
    await page.getByRole("dialog").getByRole("button", { name: "Use it" }).click();
    await page.getByText("“Only prepare” is in use.").waitFor();
    assert.deepEqual(posts.at(-1), { path: "/rules/set", body: { name: "draft-only" } });

    await button(page, "Add a rule").click();
    await page.getByLabel("When apps want to").selectOption("spend");
    await page.getByLabel("They", { exact: true }).selectOption("allow");
    await page.getByLabel("At one shop or service").fill("Acme");
    await page.getByLabel("Up to, in total").fill("50");
    await page.getByLabel("In total for a").selectOption("week");
    await page.getByLabel("Refuse what goes over the total").check();
    await page.getByLabel("Without asking me each time").check();
    const sentence = "Apps may spend money at Acme, up to 50 EUR a week, without asking you. More than 50 EUR a week is refused.";
    await page.locator("output").getByText(sentence, { exact: true }).waitFor();
    await both(page, "agent-rules-add");
    await button(page, "Add this rule").click();
    await page.getByText(`Added: ${sentence}`).waitFor();
    assert.deepEqual(posts.at(-1)!.body, {
      verb: "spend", decision: "allow", merchant: "Acme", recipient: null, currency: "EUR", max_amount: null, budget_amount: 50, budget_window: "week", enforce: true, approval: "none", without_asking: true,
    });
    await page.getByRole("button", { name: /^Remove: Apps never send messages\.$/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
    await page.getByText("The rule is removed.").waitFor();
    assert.equal(posts.at(-1)!.path, "/rules/3/remove");
  });

  await check("What apps did: figures are the app's own until confirmed, and the list has search and pages", "app#agent-rules/actions", async (page) => {
    const { posts } = await serve(page, ADMIN, used());
    await page.getByText("spent 18.5 EUR (the app's own figure) · saved 15 minutes (the app's own figure)", { exact: false }).waitFor();
    await both(page, "agent-actions");
    await button(page, "This is right: Paid for paper").click();
    await page.getByText("Confirmed.", { exact: true }).waitFor();
    assert.deepEqual(posts.at(-1), { path: "/actions/act_100/confirm", body: { minutes: 15 } });
    await button(page, "Yes, it was undone: Sent the paper back").click();
    await page.getByText("Confirmed as undone.", { exact: false }).waitFor();
    assert.deepEqual(posts.at(-1)!.body, { undone: true });
    assert.equal(await page.locator(".line-list > li").count(), 50);
    await button(page, "Show more").click();
    await page.locator(".line-list > li").nth(62).waitFor();
    await page.getByLabel("Find an action").fill("nothing like it");
    await page.clock.runFor(400);
    await page.getByText("No action matches “nothing like it”.", { exact: false }).waitFor();
  });

  await check("Skills apps wrote: the text is read as plain text before it is turned on and off again", "app#agent-rules/skills", async (page) => {
    const { posts } = await serve(page, ADMIN, used());
    await page.getByText("Waits for you", { exact: true }).waitFor();
    await button(page, "Read weekly-invoices").click();
    await page.getByText("<b>Not bold</b>", { exact: false }).waitFor();
    await page.getByText("Line 7: It names people or companies from your memory. Names: Acme.").waitFor();
    await both(page, "agent-skills");
    await button(page, "Turn on").click();
    await page.getByRole("dialog").getByRole("button", { name: "Turn on" }).click();
    await page.getByText("“weekly-invoices” is on.").waitFor();
    assert.deepEqual(posts.at(-1), { path: "/skills/weekly-invoices/enable", body: { version: 1 } });
    await button(page, "Turn off").click();
    await page.getByRole("dialog").getByRole("button", { name: "Turn off" }).click();
    await page.getByText("“weekly-invoices” is off.").waitFor();
    await button(page, "Turn on").waitFor();
  });

  await check("What apps may do says honestly that nothing was used yet, and a failed list is not an empty one", "app#agent-rules", async (page) => {
    await serve(page, ADMIN, empty());
    await page.getByText("No rules yet, so each app asks you in its own way.", { exact: false }).waitFor();
    await both(page, "agent-rules-empty");
    await page.getByRole("tab", { name: "What apps did" }).click();
    await page.getByText("No app has reported an action yet.", { exact: false }).waitFor();
    assert.equal(await page.getByLabel("Find an action").count(), 0);
    await page.getByRole("tab", { name: "Skills apps wrote" }).click();
    await page.getByText("No app has written a skill yet.", { exact: false }).waitFor();
    await page.route(`**${ADMIN}/actions*`, (r) => r.fulfill({ status: 500, json: { error: "internal" } }));
    await page.getByRole("tab", { name: "What apps did" }).click();
    await page.getByRole("button", { name: "Retry" }).waitFor();
    assert.equal(await page.getByText("No app has reported an action yet.", { exact: false }).count(), 0);
  });
}
