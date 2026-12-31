// Connected accounts, Apps, Spend and Features, against the fakes.
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Page } from "playwright";
import { automation, scenario } from "./automation-server.ts";
import { cards } from "./cards-server.ts";

type Check = (name: string, view: string, body: (page: Page) => Promise<void>, opts?: { viewport?: { width: number; height: number }; before?: () => void }) => Promise<void>;
/** Sets the settings fake: whether a daily limit is set, whether the Features keys are there, and any row by its key. Answers the saves. */
type Settings = (budget: boolean, features: boolean, over?: Record<string, object>) => Array<{ changes: Array<{ key: string; value: string | null }> }>;

const LABEL = "owner@example.test";
const REPORT = {
  since: "2026-11-02T12:00:00Z", days: 7, total_usd: 1.5, calls: 12,
  by_model: [{ key: "eu.anthropic.claude-haiku-5-5", calls: 12, usd: 1.5 }], by_operation: [], by_client: [], outcomes: [{ key: "ok", calls: 12, usd: 1.5 }],
  coverage: { unpriced_calls: 0, unpriced_models: [], no_usage_calls: 0, tokens_unrecorded_calls: 0 },
  today: { brain_usd: 0.2, spent_usd: 0.2, set_aside_usd: 0, brain_cap_usd: 3, cycle_usd: 0, cycle_cap_usd: null },
};
const app = (id: string, name: string, over: object = {}) => ({
  auth_type: "oauth", id, name, grant_types: ["authorization_code"], scope: "read write", token_ttl: null, source_id: "default", federated_read: null, redirect_uris: [],
  tenant_mode: null, grant_revision: 1, status: "active", created_at: "2026-11-01T00:00:00Z", usage: { requests_today: 0, total_requests: 0, last_used_at: null }, ...over,
});

export async function adminCChecks(check: Check, shots: string, settings: Settings): Promise<void> {
  /** No sideways scroll at 1280 and at 375; with UI_SHOTS a picture of each. */
  const both = async (page: Page, name: string) => {
    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${name}: no sideways scroll at ${width}`);
      if (shots !== "") await page.screenshot({ path: join(shots, `${name}-${width}.png`), fullPage: true });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
  };
  /** Answers these addresses on top of the fakes, and loads the page again. */
  const answers = async (page: Page, by: Record<string, { status?: number; body: unknown }>) => {
    for (const [path, a] of Object.entries(by)) await page.route((u) => u.pathname === path, (r) => r.fulfill({ status: a.status ?? 200, json: a.body }));
    await page.reload();
  };
  const card = (page: Page, name: string) => page.locator(".feature-card").filter({ has: page.getByRole("heading", { name, exact: true }) });

  await check("Connected accounts: five tabs, no word on whose an account is, and the providers are your own sign-in apps", "app#connections", async (page) => {
    await page.getByRole("heading", { name: "Connected accounts", level: 1 }).waitFor();
    assert.deepEqual(await page.getByRole("tab").allTextContents(), ["All accounts", "Add account", "Providers", "Private mail and retention", "Your publications"]);
    await page.locator(".account-entry").filter({ hasText: LABEL }).waitFor();
    assert.equal(await page.getByRole("columnheader", { name: "Whose" }).count(), 0);
    await both(page, "connected-accounts");
    await page.getByRole("tab", { name: "Providers", exact: true }).click();
    await page.getByText("Your own sign-in apps", { exact: false }).waitFor();
    await both(page, "connected-accounts-providers");
  }, { before: () => automation.reset(scenario()) });

  await check("Apps: one list with the working ones first, and a key is made right here", "app#agents", async (page) => {
    await answers(page, { "/admin/api/agents": { body: { sources: [], agents: [app("c-old", "old-app", { status: "revoked" }), app("c-web", "claude-web"), app("c-free", "loose-script")] } } });
    await page.getByRole("rowheader", { name: "claude-web" }).waitFor();
    assert.equal(await page.locator("table h2").count(), 0, "nobody to sort them by");
    assert.match(await page.locator("tbody th").last().innerText(), /old-app/);
    await both(page, "apps");
    await page.getByRole("button", { name: "Create a key", exact: true }).click();
    await page.getByRole("dialog", { name: "Create a key" }).getByLabel("Name").waitFor();
  }, { before: () => automation.reset(scenario()) });

  await check("Apps: a key is renamed under Manage, and the list and the finder know its new name", "app#agents", async (page) => {
    const keys = [app("7", "laptop", { auth_type: "api_key", grant_types: null })];
    const posts: unknown[] = [];
    await answers(page, { "/admin/api/agents": { body: { sources: [], agents: keys } } });
    await page.route("**/admin/api/api-keys/rename", async (r) => {
      const body = r.request().postDataJSON() as { name: string; label: string };
      posts.push(body);
      Object.assign(keys[0]!, { display_name: body.label });
      await r.fulfill({ json: { ok: true, ...body } });
    });
    await page.getByRole("button", { name: "Manage laptop" }).click();
    await page.getByRole("button", { name: "Rename", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Rename laptop" });
    await dialog.getByLabel("Name").fill("Claude Code, office Mac");
    await dialog.getByRole("button", { name: "Save" }).click();
    await page.getByRole("rowheader", { name: "Claude Code, office Mac" }).waitFor();
    assert.deepEqual(posts, [{ name: "laptop", id: "7", label: "Claude Code, office Mac" }]);
    await both(page, "apps-renamed");
  }, { before: () => automation.reset(scenario()) });

  await check("Apps: of two old keys with one name only the one chosen is revoked, and a refusal reads the list again", "app#agents", async (page) => {
    let reads = 0;
    const key = (id: string) => app(id, "twin", { auth_type: "api_key", grant_types: null });
    await page.route((u) => u.pathname === "/admin/api/agents", (r) => { reads += 1; return r.fulfill({ json: { sources: [], agents: [key("41"), key("42"), { ...key("43"), name: "alone" }, { ...key("44"), name: "alone", status: "revoked" }] } }); });
    const renames: unknown[] = [];
    await page.route((u) => u.pathname === "/admin/api/api-keys/rename", (r) => { renames.push(r.request().postDataJSON()); return r.fulfill({ json: { ok: true } }); });
    const sent: unknown[] = [];
    await page.route((u) => u.pathname === "/admin/api/api-keys/revoke", (r) => { sent.push(r.request().postDataJSON()); return r.fulfill({ status: 404, json: { error: "not_found", message: "It is no longer there." } }); });
    await page.reload();
    // Equal names carry the end of their id, on the row, on its buttons and in the question; a name of its own does not.
    await page.getByRole("rowheader", { name: "twin (id 41)", exact: true }).waitFor();
    await page.getByRole("rowheader", { name: "alone", exact: true }).waitFor();
    await page.getByRole("button", { name: "Manage twin (id 42)", exact: true }).click();
    await page.getByRole("button", { name: "Rename", exact: true }).click();
    await page.getByRole("dialog", { name: "Rename twin (id 42)" }).getByLabel("Name").fill("desk");
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });
    assert.deepEqual(renames, [{ name: "twin", id: "42", label: "desk" }]);
    await page.getByRole("button", { name: "Revoke", exact: true }).click();
    await page.getByRole("dialog", { name: "Revoke twin (id 42)?" }).waitFor();
    await both(page, "apps-twins");
    const before = reads;
    await page.getByRole("dialog").getByRole("button", { name: "Revoke", exact: true }).click();
    await page.getByRole("alert").getByText("twin (id 42) was not revoked. It is no longer there.").waitFor();
    assert.deepEqual(sent, [{ name: "twin", id: "42" }]);
    for (let i = 0; i < 40 && reads === before; i++) await page.waitForTimeout(25);
    assert.ok(reads > before);
  }, { before: () => automation.reset(scenario()) });

  await check("Meetings lists every recording by the day it was held, and one recorder's on request", "app#meetings", async (page) => {
    await page.getByRole("heading", { level: 1, name: "Meetings" }).waitFor();
    await page.getByRole("link", { name: "Weekly planning" }).waitFor();
    assert.deepEqual(await page.locator(".timeline .badge").allInnerTexts(), ["VoiceNotes", "Teams", "Added as a page"]);
    await both(page, "meetings");
    await page.getByLabel("Recorded by").selectOption("VoiceNotes");
    await page.getByRole("link", { name: "Weekly planning" }).waitFor({ state: "detached" });
    await page.getByRole("link", { name: "Harbour office: lease and moving dates" }).waitFor();
  }, { before: () => automation.reset(scenario()) });

  await check("Home says how much there is, and each number opens the list behind it", "app#overview", async (page) => {
    const holds = page.locator("section.panel").filter({ has: page.getByRole("heading", { name: /^What Memrain holds for you/ }) });
    await holds.getByText("36,141 pages in all.").waitFor();
    assert.deepEqual(await holds.getByRole("link").evaluateAll((all) => all.map((a) => [a.getAttribute("href"), a.textContent])), [
      ["#pages/connector-file", "24,352Files"], ["#pages/connector-mail", "7,395Emails"], ["#meetings", "88Meetings"],
      ["#pages/group%3Acalendar", "0Calendar"], ["#pages/group%3Achats", "0Chats"], ["#pages/group%3Anotes", "4,306Notes and the rest"], ["#entity", "12,757Facts"],
    ]);
    await both(page, "home");
    await holds.getByRole("link", { name: "Emails" }).click();
    const type = page.locator(".filter-bar select").first();
    await type.locator("option", { hasText: "Emails (7,395)" }).waitFor({ state: "attached" });
    assert.equal(await type.inputValue(), "connector-mail");
    await page.evaluate(() => { window.location.hash = "pages/connector-file"; });
    await page.waitForFunction(() => document.querySelector<HTMLSelectElement>(".filter-bar select")?.value === "connector-file");
  }, { before: () => automation.reset(scenario()) });

  await check("Facts: the finder names whom the facts are about, with how many", "app#entity", async (page) => {
    await page.getByLabel("Find a person, company, project or topic").fill("cora");
    await page.clock.runFor(400);
    await page.getByRole("main").getByRole("link", { name: /Cora lind/i }).waitFor();
    await page.getByText("3 facts", { exact: false }).waitFor();
  }, { before: () => automation.reset(scenario()) });

  await check("Spend: limits, total, apps and what it went on, and no list of people", "app#spend", async (page) => {
    await answers(page, { "/admin/api/spend/report": { body: REPORT }, "/admin/api/agents/spend": { body: { agents: [] } } });
    await page.getByRole("cell", { name: "Claude Haiku 5.5", exact: true }).waitFor();
    const heads = (await page.locator("main h2").allTextContents()).map((t) => t.trim());
    assert.deepEqual(["Limits", "Total", "By app", "What it went on", "Half-price fact extraction"].map((h) => heads.findIndex((x) => x.startsWith(h))), [0, 1, 2, 3, 4]);
    assert.equal(await page.getByRole("cell", { name: "Claude Haiku 5.5", exact: true }).getAttribute("title"), "eu.anthropic.claude-haiku-5-5");
    assert.equal(await page.getByLabel("Memrain may spend up to").inputValue(), "3");
    await page.getByLabel("Ask may spend up to").waitFor();
    await both(page, "spend");
  }, { before: () => { settings(true, true); automation.reset(scenario()); } });
  await check("Spend keeps what was spent apart from what is set aside, and names calls without a price or a confirmed cost and batch requests still waiting", "app#spend", async (page) => {
    await page.route((u) => u.pathname === "/admin/api/batch-lane", async (r) => {
      const response = await r.fetch();
      await r.fulfill({ response, json: { ...(await response.json()), waiting: { requests: 3, usd: 0.14 },
        missing: cards.posts.some((p) => p.path.endsWith("/batch-lane/resend")) ? [] : [{ id: "7", requests: 100, max_usd: 0.38, since: "2026-11-08T12:00:00Z" }] } });
    });
    await answers(page, {
      "/admin/api/spend/report": { body: {
        ...REPORT, today: { ...REPORT.today, brain_usd: 0.7, spent_usd: 0.2, set_aside_usd: 0.5 },
        coverage: { ...REPORT.coverage, no_usage_calls: 3, unpriced_calls: 2, unpriced_models: ["eu.example.new-model-v1:0"] },
      } },
      "/admin/api/agents/spend": { body: { agents: [] } },
    });
    const figure = (label: string) => page.locator(".metric").filter({ hasText: label }).locator(".metric-value").textContent();
    await page.getByText("Set aside today, cost not known yet", { exact: false }).waitFor();
    assert.equal(await figure("Spent today, of $3.00"), "$0.20");
    assert.equal(await figure("Set aside today"), "$0.50");
    await page.getByText("2 calls went to a model with no price", { exact: false }).getByRole("link", { name: "Enter its price" }).waitFor();
    await page.getByText("3 calls have no confirmed cost, or only part of it. The most they can cost counts against the daily limit only on the UTC day they were sent.", { exact: true }).waitFor();
    assert.equal(await figure("AI calls"), "12");
    await page.getByText("For example, 100 full-length requests in English set aside about $4.80 of your limits while they run.", { exact: false }).waitFor();
    await page.getByText("3 requests came back from a batch without an answer. What they cost is not known, so $0.14 stays set aside until midnight UTC. After that they can be sent again.", { exact: true }).waitFor();
    const lost = page.getByText("Amazon finished a batch of 100 requests, but its answers did not arrive within a day.", { exact: false });
    await lost.waitFor();
    await both(page, "spend-set-aside");
    await page.getByRole("button", { name: "Send them again" }).click();
    await page.getByText("These requests can be tried again on a future run, subject to your limits.", { exact: true }).waitFor();
    await lost.waitFor({ state: "detached" });
    assert.deepEqual(cards.posts.filter((p) => p.path.endsWith("/batch-lane/resend")).map((p) => p.body), [{ id: "7" }]);
  }, { before: () => { settings(true, true); automation.reset(scenario()); } });
  await check("Spend says what stays off without a limit", "app#spend", async (page) => {
    await answers(page, { "/admin/api/spend/report": { body: REPORT }, "/admin/api/agents/spend": { body: { agents: [] } } });
    await page.getByText("No daily limit is set. Ask and most paid background tasks stay off, but reading new pages can still cost money, without a limit.", { exact: true }).waitFor();
  }, { before: () => { settings(false, true); automation.reset(scenario()); } });

  await check("Spend: a limit of zero is no missing limit", "app#spend", async (page) => {
    const cap = (client_id: string, cap_usd_per_day: string | null) => ({ client_id, client_name: client_id, cap_usd_per_day, spent_cents_today: "0", pending_cents: "0" });
    await answers(page, {
      "/admin/api/spend/report": { body: { ...REPORT, today: { ...REPORT.today, brain_cap_usd: 0, cycle_cap_usd: 0 } } },
      "/admin/api/agents/spend": { body: { agents: [cap("closed-app", "0.00"), cap("open-app", null), cap("app-with-limit", "2.00")] } },
    });
    const cells = async (name: string) => (await page.locator("tr").filter({ has: page.getByRole("rowheader", { name, exact: true }) }).locator("td").allTextContents()).slice(-3);
    await page.getByRole("rowheader", { name: "closed-app", exact: true }).waitFor();
    assert.deepEqual([await cells("closed-app"), await cells("open-app"), await cells("app-with-limit")],
      [["$0.00", "$0.00", "Paid calls off"], ["$0.00", "none", "no limit"], ["$0.00", "$2.00", "0%"]]);
    await page.getByText("Spent today, of $0.00: paid calls are off", { exact: true }).waitFor();
    await page.getByText("Regular upkeep today, of $0.00: paid calls are off", { exact: true }).waitFor();
    await both(page, "spend-zero");
  }, { before: () => { settings(true, true); automation.reset(scenario()); } });

  let saves: ReturnType<Settings> = [];
  await check("Features: a feature that is on but lacks something reads Waiting, with the button that fixes it", "app#features", async (page) => {
    const digest = card(page, "Morning digest");
    const button = digest.getByRole("button", { name: "Morning digest", exact: true });
    await button.waitFor();
    assert.equal(await button.textContent(), "Waiting");
    assert.equal(await button.evaluate((b) => b.classList.contains("on")), false);
    await digest.getByText("background tasks are off", { exact: false }).waitFor();
    await both(page, "features-waiting");
    await digest.getByRole("button", { name: "Turn on background tasks", exact: true }).click();
    for (let i = 0; i < 100 && saves.length < 1; i++) await Bun.sleep(20);
    assert.deepEqual(saves[0]?.changes.map((c) => [c.key, c.value]), [["MEMRAIN_DAEMONS", "1"]]);
  }, { before: () => { saves = settings(true, true); automation.reset(scenario()); } });
  await check("Features: the whole card opens the feature; Best match first has its choice of model there", "app#features", async (page) => {
    await card(page, "Best match first").locator(".feature-purpose").click();
    await page.waitForURL("**#features/rerank");
    await page.getByRole("heading", { name: "Search result ranking" }).waitFor();
    await page.getByRole("radio", { name: /recommended/ }).waitFor();
    assert.equal(await page.getByRole("link", { name: "Choose the model" }).count(), 0);
    await both(page, "feature-rerank");
  }, { before: () => { settings(true, true); automation.reset(scenario()); } });
  settings(true, false);
  automation.reset(scenario());
}
