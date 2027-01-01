// What the panel says when something is unknown: a refresh that failed, a cost nobody could price, two apps with one
// name, an answer that did not come. None of them may read as good news.
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Page, Route } from "playwright";
import { account, automation, scenario } from "./automation-server.ts";
import { collections, switchedScenario } from "./collections-server.ts";
import { SIZES } from "./ui-states.ts";

type Check = (name: string, view: string, body: (page: Page) => Promise<void>, opts?: { viewport?: { width: number; height: number }; before?: () => void; noWebGL?: boolean }) => Promise<void>;

const down = (r: Route) => r.fulfill({ status: 503, json: { error: "unavailable" } });
const COVERED = { unpriced_calls: 0, unpriced_models: [] as string[], no_usage_calls: 0, tokens_unrecorded_calls: 0 };
const spend = (usd: number, calls: number, unpriced: number, noUsage = 0) => ({
  since: "2026-11-01T00:00:00Z", days: 9, total_usd: usd, calls, by_model: [], by_operation: [], by_client: [], by_phase: [], by_job: [], outcomes: [], latency: [],
  coverage: { ...COVERED, unpriced_calls: unpriced, no_usage_calls: noUsage },
  today: { brain_usd: 0, spent_usd: 0, set_aside_usd: 0, brain_cap_usd: null, cycle_usd: 0, cycle_cap_usd: null },
});
const cap = (id: string, used: number) => ({ client_id: id, client_name: "Laptop", cap_usd_per_day: "1", spent_cents_today: String(used), pending_cents: "0" });

export async function truthChecks(check: Check, shots: string, ready: () => void): Promise<void> {
  const at = { before: ready, noWebGL: true };
  const sizes = async (page: Page, name: string) => {
    for (const size of SIZES) {
      await page.setViewportSize(size);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${name}: no sideways scroll at ${size.width}`);
      if (shots !== "") await page.screenshot({ path: join(shots, `truth-${name}-${size.width}.png`), fullPage: true });
    }
  };
  /** The checks of Home, all quiet; `over` replaces an answer. */
  const home = async (page: Page, over: Record<string, (r: Route) => Promise<void>> = {}) => {
    const quiet: Record<string, unknown> = {
      "agents/spend": { agents: [] }, "health-indicators": { access_ending_7d: 0, error_rate_24h: 0 }, "trust/proposals*": { proposals: [], next_cursor: null },
      "write-gate/holds*": { holds: [] }, "write-gate/rows*": { holds: [], total: 0 }, "notifications/summary": { open: 0, unread: 0, by_kind: {} },
    };
    for (const [path, json] of Object.entries(quiet)) await page.route(`**/admin/api/${path}`, over[path] ?? ((r) => r.fulfill({ json })));
    for (const [path, answer] of Object.entries(over)) if (!(path in quiet)) await page.route(`**/admin/api/${path}`, answer);
    await page.reload();
  };
  const needs = (page: Page) => page.getByRole("region", { name: "Needs you" });

  await check("Truth: Home takes back “Everything is working” when a later check fails, and says so again once it answers", "app#overview", async (page) => {
    let broken = false;
    await home(page, { "notifications/summary": (r) => (broken ? down(r) : r.fulfill({ json: { open: 0, unread: 0, by_kind: {} } })) });
    await needs(page).getByText("Everything is working.", { exact: false }).waitFor();
    broken = true;
    await page.clock.runFor(61_000);
    await needs(page).getByText("We could not check for problems", { exact: false }).waitFor();
    assert.equal(await needs(page).getByText("Everything is working", { exact: false }).count(), 0);
    await sizes(page, "home-failed");
    broken = false;
    await needs(page).getByRole("button", { name: "Try again" }).click();
    await needs(page).getByText("Everything is working.", { exact: false }).waitFor();
  }, at);

  await check("Truth: a list read before a failure is dated, and an empty one is not called empty", "app#overview", async (page) => {
    let broken = false;
    await home(page, { "spend/report?month=1": (r) => (broken ? down(r) : r.fulfill({ json: spend(2, 4, 0) })) });
    const month = page.getByRole("region", { name: "Spend this month" });
    await month.getByText("$2.00", { exact: true }).waitFor();
    broken = true;
    await page.clock.runFor(301_000);
    await month.getByRole("button", { name: "Retry" }).waitFor();
    await month.getByText(/What you see is from 9 Nov, \d\d:\d\d\./).waitFor();
    await sizes(page, "home-old");
  }, at);

  await check("Truth: a cost nobody could price is not a price of nothing, on Home and on Status", "app#overview", async (page) => {
    await home(page, {
      "spend/report?month=1": (r) => r.fulfill({ json: spend(0, 1, 1) }),
      value: (r) => r.fulfill({ json: { window_days: 30, state: "complete", rows: [{ id: "model_spend", label: "Spend", status: "measured", value: { usd: 1.5, calls: 3, unknown_calls: 2 } }] } }),
    });
    const month = page.getByRole("region", { name: "Spend this month" });
    await month.getByText("Cost unknown", { exact: true }).waitFor();
    await month.getByText("The cost of 1 call is not known", { exact: false }).waitFor();
    assert.equal(await month.getByText("$0.00", { exact: true }).count(), 0);
    const did = page.getByRole("region", { name: "What Memrain did in 30 days" });
    await did.getByText("$1.50 known", { exact: true }).waitFor();
    await did.getByText("3 calls, 2 with no known cost", { exact: true }).waitFor();
    await sizes(page, "home-cost");
    await page.route("**/admin/api/spend/report?days=1", (r) => r.fulfill({ json: spend(0, 2, 2) }));
    await page.route("**/admin/api/spend/report?days=7", (r) => r.fulfill({ json: spend(3, 9, 1, 1) }));
    await page.goto(page.url().replace(/#.*/, "#activity"));
    await page.reload();
    const tile = page.locator(".tile").filter({ hasText: "Closest to its limit" });
    await tile.getByText("Cost unknown", { exact: false }).waitFor();
    await tile.getByText("$3.00 known", { exact: true }).waitFor();
    await page.getByText("Spend, last 7 days: $3.00 known", { exact: false }).waitFor();
    await sizes(page, "status-cost");
  }, at);

  await check("Truth: a figure of Home that is switched off says so and leads to where it is switched on", "app#overview", async (page) => {
    await home(page, {
      value: (r) => r.fulfill({ json: { window_days: 30, state: "complete", rows: [
        { id: "conversations", label: "Conversations", status: "measured", value: { total: 1240, new_in_window: 64 } },
        { id: "brought_up", label: "Brought up", status: "measured", value: { pages: 73, opened: null } },
        { id: "loops_closed", label: "Loops", status: "off", turn_on: "MEMRAIN_LOOPS_EXTRACT" },
      ] } }),
    });
    const did = page.getByRole("region", { name: "What Memrain did in 30 days" });
    await did.getByText("64 new", { exact: true }).waitFor();
    await did.getByText("73", { exact: true }).waitFor();
    assert.equal(await did.getByText("opened afterwards", { exact: false }).count(), 0);
    await did.getByText("Off", { exact: true }).waitFor();
    await sizes(page, "home-off");
    await did.getByRole("link", { name: "Turn on" }).click();
    await page.waitForURL(/#features\/promises$/);
  }, at);

  await check("Truth: Status does not say no app has a limit when the limits were not read", "app#activity", async (page) => {
    let broken = true;
    await page.route("**/admin/api/agents/spend", (r) => (broken ? down(r) : r.fulfill({ json: { agents: [cap("client-AAAAAA", 90), cap("client-BBBBBB", 50)] } })));
    await page.route("**/admin/api/spend/report?days=7", (r) => (broken ? down(r) : r.fulfill({ json: spend(3, 9, 0) })));
    await page.reload();
    const tile = page.locator(".tile").filter({ hasText: "Closest to its limit" });
    await tile.getByRole("button", { name: "Retry" }).waitFor();
    assert.equal(await tile.getByText("not known", { exact: true }).count(), 3);
    assert.equal(await tile.getByText("no app has a limit", { exact: true }).count(), 0);
    await sizes(page, "status-unread");
    broken = false;
    await tile.getByRole("button", { name: "Retry" }).click();
    await tile.getByText("Laptop (id AAAAAA) 90%", { exact: true }).waitFor();
    await tile.getByText("$3.00", { exact: true }).waitFor();
    assert.equal(await tile.getByRole("button", { name: "Retry" }).count(), 0);
  }, at);

  await check("Truth: Home counts what waits without missing the pages it did not read", "app#overview", async (page) => {
    let answer = { n: 50, next: "more" as string | null };
    await home(page, { "trust/proposals*": (r) => r.fulfill({ json: { proposals: Array.from({ length: answer.n }, (_, i) => ({ id: i })), next_cursor: answer.next } }) });
    await needs(page).getByText("At least 50 changes wait for your approval", { exact: true }).waitFor();
    answer = { n: 200, next: null };
    await page.reload();
    await needs(page).getByText("200 changes wait for your approval", { exact: true }).waitFor();
  }, at);

  const twins = (ids = ["client-AAAAAA", "client-BBBBBB"], names = ids.map(() => "Laptop")) => {
    const s = switchedScenario() as { collections: Array<{ id: string; readers: unknown[] }>; sources: Array<{ also: unknown[] }>; credentials: unknown[] };
    s.credentials = ids.map((id, i) => ({ kind: "client", name: names[i], id, member: "tom", mode: "selected", grants: [], reads: [], ceiling: ["work"], unscoped: false }));
    for (const c of s.collections) c.readers = [];
    for (const x of s.sources) x.also = [];
    collections.reset(s as unknown as Record<string, unknown>);
  };
  await check("Truth: two apps with one name are told apart where a person ticks, checks and reads the result", "app#collections", async (page) => {
    await page.getByLabel("Source", { exact: true }).selectOption({ label: "Work sharepoint" });
    await page.getByRole("button", { name: "Change who can read", exact: true }).click();
    const box = page.getByRole("dialog", { name: "Who can read Work sharepoint" });
    await box.getByRole("checkbox", { name: /^Laptop \(id AAAAAA\)/ }).waitFor();
    await box.getByRole("checkbox", { name: /^Laptop \(id BBBBBB\)/ }).click();
    const ask = page.getByRole("dialog", { name: "Let Laptop (id BBBBBB) read Work?" });
    await ask.getByLabel("Who starts reading").getByText("Laptop (id BBBBBB)", { exact: false }).waitFor();
    await sizes(page, "twins");
    await ask.getByRole("button", { name: "Apply change" }).click();
    await box.getByText("Laptop (id BBBBBB) can read Work now.", { exact: true }).waitFor();
  }, { noWebGL: true, before: () => { ready(); twins(); } });

  await check("Truth: apps whose ids end alike, or that are named like another app's label, never read the same", "app#collections", async (page) => {
    await page.getByLabel("Source", { exact: true }).selectOption({ label: "Work sharepoint" });
    await page.getByRole("button", { name: "Change who can read", exact: true }).click();
    const box = page.getByRole("dialog", { name: "Who can read Work sharepoint" });
    const boxes = box.getByRole("checkbox", { name: /^Laptop/ });
    await boxes.first().waitFor();
    assert.equal(await boxes.count(), 3);
    await sizes(page, "twins-alike-list");
    const said: string[] = [];
    for (const i of [0, 1, 2]) {
      await boxes.nth(i).click();
      const ask = page.getByRole("dialog", { name: /^Let Laptop/ });
      await ask.getByRole("button", { name: "Apply change" }).waitFor();
      await ask.getByLabel("Who starts reading").getByText("Laptop", { exact: false }).first().waitFor();
      said.push((await ask.innerText()).split("\n")[0]!);
      if (i === 0) await sizes(page, "twins-alike");
      await page.keyboard.press("Escape");
      await ask.waitFor({ state: "detached" });
    }
    assert.deepEqual(said.sort(), ["Let Laptop (id 4fedcba) read Work?", "Let Laptop (id fedcba) read Work?", "Let Laptop (id ffedcba) read Work?"]);
  }, { noWebGL: true, before: () => { ready(); twins(["client-abcdeffedcba", "client-987654fedcba", "client-00000a111111"], ["Laptop", "Laptop", "Laptop (id fedcba)"]); } });

  await check("Truth: the list of calls tells two apps with one name apart, and one app's own lines keep its plain name", "app#log", async (page) => {
    const call = (id: number, logged: string, name: string) => ({ id, agent_name: logged, app_name: name, operation: "search", latency_ms: 9, status: "success", error_message: null, created_at: "2026-11-09T11:00:00Z" });
    await page.route("**/admin/api/requests?*", (r) => r.fulfill({ json: { page: 1, per_page: 25, total: 5, rows: [
      call(5, "memrain_00000000000000000000000000aaaaaa", "Laptop"), call(4, "memrain_00000000000000000000000000bbbbbb", "Laptop"), call(3, "first-key", "Laptop"),
      call(2, "memrain_00000000000000000000000000cccccc", "Phone"), call(1, "memrain_00000000000000000000000000cccccc", "Phone"),
    ] } }));
    await page.reload();
    await page.locator("tbody").getByText("Laptop (id aaaaaa)", { exact: true }).waitFor();
    assert.deepEqual(await page.locator("tbody th").allTextContents(), ["Laptop (id aaaaaa)", "Laptop (id bbbbbb)", "Laptop (id first-key)", "Phone", "Phone"]);
    await sizes(page, "requests-twins");
  }, at);

  await check("Truth: a grant that opens nothing says it is saved and what is still missing", "app#collections", async (page) => {
    await page.route("**/admin/api/collections/work/grant", (r) => r.fulfill({ json: { ok: true, diff: { revision: 7, known: true, gain: [], lose: [] } } }));
    await page.getByLabel("Source", { exact: true }).selectOption({ label: "Work sharepoint" });
    await page.getByRole("button", { name: "Change who can read", exact: true }).click();
    const box = page.getByRole("dialog", { name: "Who can read Work sharepoint" });
    await box.getByRole("checkbox", { name: /^chatgpt/ }).click();
    await page.getByRole("dialog", { name: "Let chatgpt read Work?" }).getByRole("button", { name: "Apply change" }).click();
    const said = box.getByRole("status").filter({ hasText: "Saved." });
    await said.waitFor();
    assert.equal(await page.getByText("chatgpt can read Work now.", { exact: false }).count(), 0);
    await said.getByRole("link").first().waitFor();
    await sizes(page, "grant-nothing");
  }, { noWebGL: true, before: () => {
    ready();
    const s = switchedScenario() as { credentials: Array<{ id: string; mode: string | null; reads: unknown[] }> };
    const app = s.credentials.find((c) => c.id === "chatgpt")!;
    app.mode = null;
    app.reads = [];
    collections.reset(s as unknown as Record<string, unknown>);
  } });

  await check("Truth: a Telegram link that was used does not come back, and an older chat does not hide a new link", "app#services", async (page) => {
    const bot = { configured: true, bot_username: "memrain_example_bot", connected: true, connected_at: "2026-11-09T10:00:00Z", last_update_at: null, last_error: null, enabled: true, notify: true };
    const waits = (link_id: string) => ({ link_id, state: "unconfirmed", member_id: null, member_name: null, chat_id: "77", label: "Phone", requested_at: "2026-11-09T12:00:00Z", confirm_expires_at: "2026-11-09T12:20:00Z" });
    let chats: object[] = [];
    let links = 0;
    let used: string[] = [];
    await page.route(/\/admin\/api\/telegram(\?|$)/, (r) => r.fulfill({ json: { vault: { ready: true, reason: null }, public_url: "https://memrain.example.test", bot, webhook: { state: "ok", other_host: null, pending_update_count: 0, last_error_at: null, last_error_message: null, error: null }, chats, chats_total: chats.length, chats_next_cursor: null, used_links: used } }));
    await page.route("**/admin/api/telegram/link", (r) => r.fulfill({ json: { deep_link: `https://t.me/memrain_example_bot?start=example${++links}`, mark: `m${links}`, expires_at: "2026-11-09T12:10:00Z" } }));
    await page.route("**/admin/api/telegram/chats/reject", (r) => { chats = []; return r.fulfill({ json: { ok: true } }); });
    await page.reload();
    const open = page.getByRole("link", { name: "Open the link in Telegram" });
    await page.getByRole("button", { name: "Link my Telegram" }).click();
    await open.waitFor();
    chats = [waits("l1")];
    used = ["m1"];
    await page.clock.runFor(10_500);
    await page.getByLabel("Number for Phone").waitFor();
    assert.equal(await open.count(), 0);
    await page.getByRole("button", { name: "Not me", exact: true }).click();
    await page.getByLabel("Number for Phone").waitFor({ state: "detached" });
    assert.equal(await open.count(), 0, "a used link stays gone");
    // A chat that waited before the link was made says nothing about it.
    chats = [waits("l2")];
    await page.clock.runFor(10_500);
    await page.getByLabel("Number for Phone").waitFor();
    await page.getByRole("button", { name: /^(New link|Link my Telegram)$/ }).click();
    await open.waitFor();
    assert.equal(await open.getAttribute("href"), "https://t.me/memrain_example_bot?start=example2");
    // The link was used and a new one asked for between two looks: the chat the old one brought says nothing about the new one.
    chats = [waits("l2"), { ...waits("l3"), chat_id: "78", label: "Tablet" }];
    used = ["m1", "m2"];
    await page.getByRole("button", { name: "New link", exact: true }).click();
    await page.getByLabel("Number for Tablet").waitFor();
    await page.clock.runFor(10_500);
    await page.waitForTimeout(100);
    assert.equal(await open.getAttribute("href", { timeout: 2000 }), "https://t.me/memrain_example_bot?start=example3");
    await sizes(page, "telegram-new-link");
    used = ["m1", "m2", "m3"];
    await page.clock.runFor(10_500);
    await open.waitFor({ state: "detached" });
  }, at);

  await check("Truth: a fact counts as gone only when the server says so, not when it answers that it does not know it", "app#entity/people%2Fcora-lind", async (page) => {
    const facts = ["1", "2"].map((id) => ({ id, fact: `Cora signs lease ${id}.`, kind: "responsibility", confidence: 0.9, valid_from: "2026-11-01", valid_until: null, visibility: "world", source_slug: "notes/harbour", written_at: "2026-11-09T09:00:00Z" }));
    await page.route("**/admin/api/tool", (r) => r.fulfill({ json: { ok: true, data: (r.request().postDataJSON() as { name: string }).name === "entity_recall" ? { page: { slug: "people/cora-lind", title: "Cora Lind" }, facts, timeline: [] } : { supersessions: [] } } }));
    await page.route("**/admin/api/facts/forgettable?ids=*", (r) => r.fulfill({ json: { ids: [1, 2] } }));
    await page.route("**/admin/api/facts/1/forget", (r) => r.fulfill({ status: 404, json: { error: "not_found", message: "There is no such fact among those you can forget." } }));
    await page.route("**/admin/api/facts/2/forget", (r) => r.fulfill({ json: { status: "gone" } }));
    await page.reload();
    const forget = async (id: string) => {
      await page.getByRole("button", { name: `Forget: Cora signs lease ${id}.` }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Forget", exact: true }).click();
    };
    await forget("1");
    const alert = page.getByRole("alert").filter({ hasText: "Memrain did not confirm that it forgot this fact." });
    await alert.waitFor();
    assert.doesNotMatch(await alert.innerText(), /already gone|no longer/);
    await page.getByRole("button", { name: "Forget: Cora signs lease 1." }).waitFor();
    await sizes(page, "forget-404");
    await forget("2");
    await page.getByText("This fact was already gone.", { exact: true }).waitFor();
  }, at);

  await check("Truth: a sign-in check that did not answer is not a missing web address", "app#login", async (page) => {
    let broken = true;
    await page.route("**/admin/api/passkey/status", (r) => (broken ? down(r) : r.fulfill({ json: { available: true } })));
    await page.reload();
    await page.getByText("We could not check whether passkeys work here.", { exact: false }).waitFor();
    assert.equal(await page.getByText("no web address set", { exact: false }).count(), 0);
    await page.getByText("Use a recovery code", { exact: true }).waitFor();
    await sizes(page, "login-unknown");
    broken = false;
    await page.getByRole("button", { name: "Try again" }).click();
    await page.getByText("We could not check whether passkeys work here.", { exact: false }).waitFor({ state: "detached" });
    broken = true;
    await page.goto(page.url().replace(/#.*/, "#enroll"));
    await page.reload();
    await page.getByText("We could not check whether passkeys work here.", { exact: false }).waitFor();
    assert.equal(await page.getByText("no web address set", { exact: false }).count(), 0);
    await sizes(page, "enroll-unknown");
    broken = false;
    await page.getByRole("button", { name: "Try again" }).click();
    await page.getByText("We could not check whether passkeys work here.", { exact: false }).waitFor({ state: "detached" });
  }, at);

  await check("Truth: a dialog puts the cursor on a control that works", "app#collections", async (page) => {
    await page.getByLabel("Source", { exact: true }).selectOption({ label: "Work sharepoint" });
    await page.getByRole("button", { name: "Change who can read", exact: true }).click();
    const box = page.getByRole("dialog", { name: "Who can read Work sharepoint" });
    await box.getByRole("checkbox").first().waitFor();
    assert.equal(await box.evaluate((el) => el.contains(document.activeElement)), true);
    await page.keyboard.press("Tab");
    assert.equal(await box.evaluate((el) => el.contains(document.activeElement)), true);
  }, { noWebGL: true, before: () => {
    ready();
    const s = switchedScenario() as { credentials: Array<{ ceiling: string[] }>; };
    for (const c of s.credentials) c.ceiling = [];
    collections.reset(s as unknown as Record<string, unknown>);
  } });

  await check("Truth: the settings tabs answer the arrow keys, and the history never shows another setting's changes", "app#settings", async (page) => {
    const entry = (id: number, key: string) => ({ id, key, action: "set", old_value: null, new_value: "1", actor: "admin", via: "admin", at: "2026-11-09T09:00:00Z" });
    let hold: Array<() => void> | null = null;
    await page.route("**/admin/api/settings/audit*", async (r) => {
      const key = new URL(r.request().url()).searchParams.get("key") ?? "";
      if (key === "") return r.fulfill({ json: { entries: [entry(1, "MEMRAIN_FIRST")], next_cursor: "older" } });
      if (hold !== null) await new Promise<void>((done) => { hold!.push(done); });
      return key === "MEMRAIN_SECOND" ? r.fulfill({ json: { entries: [entry(2, "MEMRAIN_SECOND")], next_cursor: null } }) : down(r);
    });
    await page.reload();
    const settings = page.getByRole("tab", { name: "Settings", exact: true });
    const history = page.getByRole("tab", { name: "Change history", exact: true });
    await settings.focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await history.getAttribute("aria-selected"), "true");
    assert.equal(await history.evaluate((el) => el === document.activeElement), true);
    await page.getByRole("tabpanel", { name: "Change history" }).waitFor();
    const list = page.locator(".audit-entry");
    await list.getByText("MEMRAIN_FIRST", { exact: false }).first().waitFor();
    hold = [];
    await page.getByLabel("Find a setting").fill("MEMRAIN_SECOND");
    await page.waitForFunction(() => document.querySelector(".settings-history")?.textContent?.includes("Loading"));
    assert.equal(await list.count(), 0, "rows of the old filter are gone while the new one loads");
    assert.equal(await page.getByRole("button", { name: "Show older changes" }).count(), 0);
    for (const go of hold) go();
    hold = null;
    await list.getByText("MEMRAIN_SECOND", { exact: false }).first().waitFor();
    await sizes(page, "settings-history");
    await page.getByLabel("Find a setting").fill("MEMRAIN_THIRD");
    await page.getByText("The change history could not be loaded.", { exact: false }).waitFor();
    assert.equal(await list.count(), 0, "a failed read does not leave another setting's changes");
  }, at);

  await check("Truth: a held document names the page that is in its way", "app#connections", async (page) => {
    const ask = "Another page is saved at “docs/plan/part-002”, where a part of this document belongs. Copy what you need from that page to another one and delete it, then try this document again.";
    automation.reset(scenario({ accounts: [account({ held_items: 2, held_ask: ask })] }));
    await page.reload();
    await page.getByText(`2 items held: they could not be saved. ${ask}`).waitFor();
    await page.getByRole("button", { name: "Retry held items" }).waitFor();
    await sizes(page, "held-ask");
  }, at);
}
