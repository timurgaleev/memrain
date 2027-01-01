// What the panel says about its own state (while it waits, when a read or a save fails, after it worked), and how it looks, measured.
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Locator, Page, Route } from "playwright";
import { ZipWriter } from "../../src/core/zip-writer.ts";
import { account, automation, scenario } from "./automation-server.ts";
import { cards } from "./cards-server.ts";
import { chat, chatScenario } from "./chat-server.ts";
import { collections, switchedScenario } from "./collections-server.ts";
import { sharing, sharingScenario } from "./team-server.ts";
import { tourAutomation, tourCollections, tourSharing } from "./tour-data.ts";

type Check = (name: string, view: string, body: (page: Page) => Promise<void>, opts?: { viewport?: { width: number; height: number }; timezoneId?: string; before?: () => void }) => Promise<void>;
type Saves = Array<{ changes: Array<{ key: string; value: string | null }> }>;

const NOW = "2026-11-09T09:00:00Z";
const TOOL = "**/admin/api/tool";
/** A passkey that says yes. */
export const PASSKEY = () => {
  const bytes = () => new Uint8Array([1, 2, 3]).buffer;
  const credential = {
    id: "AQID", rawId: bytes(), type: "public-key", authenticatorAttachment: "platform", getClientExtensionResults: () => ({}),
    response: { authenticatorData: bytes(), clientDataJSON: bytes(), signature: bytes(), userHandle: null },
  };
  Object.defineProperty(navigator, "credentials", { configurable: true, value: { get: async () => credential } });
};
const PAGE = { slug: "notes/harbour", title: "Harbour office move", type: "note", source_id: "default", updated_at: NOW };
const SHARED = { thread: { id: "t1", title: "Offsite plans", created_at: NOW, updated_at: NOW }, messages: [
  { id: 11, role: "user", content: "When is the offsite?", status: null, citations: [], gaps: [], model: null, cost_usd: null, trace: [], created_at: NOW, saved_slug: null },
  { id: 12, role: "assistant", content: "In March [1].", status: "ok", citations: [{ n: 1, slug: "notes/history", title: "History fixture" }], gaps: [], model: "small-1", cost_usd: 0.0009, trace: [], created_at: NOW, saved_slug: null,
    shares: { count: 2, until: "2026-11-14T09:00:00Z" } },
] };
const sharedChat = () => chat.reset(chatScenario({ share: true, threads: [{ id: "t1", title: "Offsite plans", updated_at: NOW, message_count: 2 }], details: { t1: structuredClone(SHARED) } }));

/**
 * What stands crooked on the page as it is now: a sideways scroll, a table or a row of tabs that hides its end, something wider
 * than its box, and neighbours in one row of controls that differ in height or stand off the line. The table of who reads what has
 * a column per app, so it may scroll.
 */
export const crooked = (page: Page): Promise<string[]> => page.evaluate(() => {
  const out: string[] = [];
  const main = document.querySelector("main") ?? document.body;
  const seen = (e: Element) => (e as HTMLElement).offsetParent !== null && e.getBoundingClientRect().width > 1;
  const name = (e: Element) => `${e.tagName.toLowerCase()}.${e.getAttribute("class") ?? ""} "${(e.getAttribute("aria-label") ?? e.textContent ?? "").trim().slice(0, 40)}"`;
  const wide = document.documentElement.scrollWidth - window.innerWidth;
  if (wide > 0) out.push(`the page scrolls ${wide}px sideways`);
  for (const e of main.querySelectorAll(".table-wrap:not(.matrix-table), .tabs")) {
    if (seen(e) && e.scrollWidth > e.clientWidth + 1) out.push(`${e.scrollWidth - e.clientWidth}px hidden in ${name(e)}`);
  }
  for (const e of main.querySelectorAll(".field, .panel, .btn, input, select, form, details, dl, ul, p")) {
    const box = e.parentElement!;
    const over = e.getBoundingClientRect().right - box.getBoundingClientRect().right;
    if (seen(e) && over > 1.5 && getComputedStyle(e).position === "static" && getComputedStyle(box).overflowX === "visible") out.push(`${Math.round(over)}px wider than its box: ${name(e)}`);
  }
  const controls = [...main.querySelectorAll("button:not(.info-tip, .btn-link, .tab, .switch-btn, .collection-btn, .tag-x, .chip-remove, .icon-btn), a.btn, select, input:not([type=checkbox], [type=radio], [type=file], [type=range])")].filter(seen);
  for (const a of controls) {
    const b = controls.find((x) => x !== a && x.parentElement === a.parentElement && x.getBoundingClientRect().left >= a.getBoundingClientRect().right
      && Math.min(x.getBoundingClientRect().bottom, a.getBoundingClientRect().bottom) - Math.max(x.getBoundingClientRect().top, a.getBoundingClientRect().top) > 10);
    if (!b) continue;
    const [m, n] = [a.getBoundingClientRect(), b.getBoundingClientRect()];
    if (Math.abs(m.height - n.height) > 1 || Math.abs(m.top - n.top) > 1.5) out.push(`${m.height} and ${n.height}px high, tops ${Math.round(m.top)} and ${Math.round(n.top)}: ${name(a)} | ${name(b)}`);
  }
  return out;
});
export const SIZES = [{ width: 1280, height: 900 }, { width: 820, height: 1100 }, { width: 375, height: 800 }];

export async function stateChecks(check: Check, shots: string, settings: (budget: boolean, features: boolean, over?: Record<string, object>) => Saves): Promise<void> {
  /** No sideways scroll at 1280, 820 and 375; with UI_SHOTS a picture of each. */
  const sizes = async (page: Page, name: string) => {
    for (const width of [1280, 820, 375]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${name}: no sideways scroll at ${width}`);
      if (shots !== "") await page.screenshot({ path: join(shots, `states-${name}-${width}.png`), fullPage: true });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
  };
  const until = async (done: () => boolean, what: string) => {
    for (let i = 0; i < 100 && !done(); i++) await Bun.sleep(20);
    assert.ok(done(), what);
  };
  const ready = () => { settings(true, true); automation.reset(scenario()); sharing.reset(sharingScenario()); collections.reset(switchedScenario()); cards.reset(); };

  await check("States: All pages keeps one time window from its first page to its last", "app#pages", async (page) => {
    const asked: Array<Record<string, unknown>> = [];
    let fail = false;
    await page.route(TOOL, async (r) => {
      const { name, arguments: args } = r.request().postDataJSON() as { name: string; arguments: Record<string, unknown> };
      if (name !== "page_list") return r.fallback();
      asked.push(args);
      if (fail) return r.fulfill({ status: 503, json: { error: "db_busy" } });
      const n = asked.length;
      return r.fulfill({ json: { ok: true, data: { pages: [{ ...PAGE, slug: `notes/p${n}`, title: `Page ${n}` }], next_cursor: `c${n}` } } });
    });
    await page.reload();
    await page.getByRole("combobox", { name: /^Updated/ }).selectOption("7");
    await page.waitForFunction(() => document.querySelectorAll("tbody tr").length === 1);
    await until(() => asked.at(-1)?.["since"] !== undefined, "the list was asked for the last 7 days");
    const first = asked.at(-1)!;
    await page.clock.runFor(5_000);
    await page.getByRole("button", { name: "Show more" }).click();
    await page.waitForFunction(() => document.querySelectorAll("tbody tr").length === 2);
    assert.equal(asked.at(-1)!["since"], first["since"], "the server's cursor belongs to the first page's filters");
    assert.equal(typeof asked.at(-1)!["cursor"], "string");
    fail = true;
    await page.getByRole("button", { name: "Show more" }).click();
    await page.getByRole("alert").first().waitFor();
    assert.equal(await page.locator("tbody tr").count(), 2, "what is there stays");
  }, { before: ready });

  await check("States: a number on Home opens the pages it counted", "app#overview", async (page) => {
    const lists: Array<Record<string, unknown>> = [];
    page.on("request", (r) => {
      if (!r.url().endsWith("/admin/api/tool")) return;
      const { name, arguments: args } = r.postDataJSON() as { name: string; arguments: Record<string, unknown> };
      // Home reads a list of its own: what changed today.
      if (name === "page_list" && r.frame().url().includes("#pages")) lists.push(args);
    });
    await page.getByRole("link", { name: /Notes and the rest/ }).click();
    const type = page.getByRole("combobox", { name: /^Type/ });
    await type.waitFor();
    await until(() => lists.length > 0, "the list was read");
    assert.equal(await type.evaluate((s) => (s as HTMLSelectElement).selectedOptions[0]!.textContent), "Notes and the rest");
    assert.deepEqual(lists.map((l) => l["group"]), ["notes"]);
    await sizes(page, "group");
    await type.selectOption("");
    await until(() => lists.length === 2, "All reads the list again");
    assert.equal(lists[1]!["group"], undefined);
  }, { before: ready });

  await check("States: an answer that is no JSON says so instead of an empty page", "app#connections", async (page) => {
    let html = true;
    await page.route(/\/admin\/api\/connectors(\?|$)/, (r) => (html ? r.fulfill({ contentType: "text/html", body: "<html>Sign in to the network</html>" }) : r.fallback()));
    await page.reload();
    await page.getByText("Memrain gave an answer this page cannot read. Reload the page.", { exact: false }).first().waitFor();
    await sizes(page, "no-json");
    html = false;
    await page.getByRole("button", { name: /^(Retry|Try again)$/ }).first().click();
    await page.locator(".account-entry").first().waitFor();
  }, { before: () => { ready(); automation.reset(scenario({ accounts: [account()] })); } });

  await check("States: a Telegram link that ran out says so, and a chat that used it takes the link away", "app#services", async (page) => {
    const bot = { configured: true, bot_username: "memrain_example_bot", connected: true, connected_at: NOW, last_update_at: null, last_error: null, enabled: true, notify: true };
    let chats: object[] = [];
    await page.route(/\/admin\/api\/telegram(\?|$)/, (r) => r.fulfill({ json: { vault: { ready: true, reason: null }, public_url: "https://memrain.example.test", bot, webhook: { state: "ok", other_host: null, pending_update_count: 0, last_error_at: null, last_error_message: null, error: null }, chats, chats_total: chats.length, chats_next_cursor: null, used_links: chats.length > 0 ? ["m1"] : [] } }));
    await page.route("**/admin/api/telegram/link", (r) => r.fulfill({ json: { deep_link: "https://t.me/memrain_example_bot?start=example", mark: "m1", expires_at: "2026-11-09T12:10:00Z" } }));
    await page.reload();
    const card = page.locator("section.panel").filter({ has: page.getByRole("heading", { name: "Telegram", exact: true }) });
    const open = card.getByRole("link", { name: "Open the link in Telegram" });
    await card.getByRole("button", { name: "Link my Telegram" }).click();
    await open.waitFor();
    await sizes(page, "telegram-link");
    await page.clock.runFor(11 * 60_000);
    await card.getByText("The link has run out. If you did not use it, press New link.").waitFor();
    assert.equal(await open.count(), 0);
    await sizes(page, "telegram-ran-out");
    // The chat turns up without a reload.
    chats = [{ link_id: "l1", state: "unconfirmed", member_id: null, member_name: null, chat_id: "77", label: "Erin on the phone", requested_at: NOW, confirm_expires_at: "2026-11-09T12:20:00Z" }];
    await page.clock.runFor(10_500);
    await card.getByLabel("Number for Erin on the phone").waitFor();
    assert.equal(await card.getByText("The link has run out", { exact: false }).count(), 0);
    await sizes(page, "telegram-confirm");
  }, { before: ready });

  await check("States: an answer shared before shows until when and can end its links", "app#ask/t1", async (page) => {
    await page.addInitScript(PASSKEY);
    let down = false;
    await page.route(/\/api\/chat\/messages\/[^/]+\/share$/, (r) => (down ? r.fulfill({ status: 503, json: { error: "unavailable" } }) : r.fallback()));
    await page.reload();
    await page.getByText("Shared until 14 Nov", { exact: false }).waitFor();
    await sizes(page, "share");
    down = true;
    await page.getByRole("button", { name: "End all 2 links" }).click();
    await page.locator(".chat-share").getByRole("alert").waitFor();
    await page.getByRole("button", { name: "End all 2 links" }).waitFor();
    down = false;
    await page.getByRole("button", { name: "End all 2 links" }).click();
    await page.getByText("All links ended.").waitFor();
    assert.equal(await page.getByText("Shared until", { exact: false }).count(), 0);
    assert.equal(chat.requests.filter((r) => r.method === "DELETE").length, 1);
    await page.getByRole("button", { name: "Share link", exact: true }).waitFor();
  }, { before: () => { ready(); sharedChat(); } });

  const shareOf = () => (chat.state.details["t1"]!["messages"] as Array<Record<string, unknown>>)[1]!;
  await check("States: a share link that runs out while the page is open stops saying it works", "app#ask/t1", async (page) => {
    await page.getByText("Shared until", { exact: false }).waitFor();
    await page.clock.runFor(10 * 60_000);
    await page.waitForFunction(() => !document.body.textContent?.includes("Shared until"));
    await page.getByRole("button", { name: "Share link", exact: true }).waitFor();
  }, { before: () => { ready(); sharedChat(); (chat.state.details["t1"]!["messages"] as Array<Record<string, unknown>>)[1]!["shares"] = { count: 1, until: "2026-11-09T12:05:00Z" }; } });
  await check("States: links that work are shown and can be ended while Memrain cannot say whether sharing is on", "app#ask/t1", async (page) => {
    await page.addInitScript(PASSKEY);
    let down = true;
    await page.route(/\/api\/chat\/share$/, (r) => (down ? r.fulfill({ status: 503, json: { error: "unavailable" } }) : r.fallback()));
    await page.reload();
    await page.getByText("Shared until 14 Nov", { exact: false }).waitFor();
    assert.equal(await page.getByRole("button", { name: /^(Share link|Make a new link)$/ }).count(), 0, "no new link without a yes");
    await sizes(page, "share-unknown");
    await page.getByRole("button", { name: "End all 2 links" }).click();
    await page.getByText("All links ended.").waitFor();
    down = false;
    await page.clock.runFor(31_000);
    await page.getByRole("button", { name: "Share link", exact: true }).waitFor();
  }, { before: () => { ready(); sharedChat(); } });
  await check("States: the count of links is the server's, after one ran out, one was made and all were ended elsewhere", "app#ask/t1", async (page) => {
    await page.addInitScript(PASSKEY);
    await page.route(/\/api\/chat\/messages\/[^/]+\/share$/, async (r) => {
      if (r.request().method() === "POST") shareOf()["shares"] = { count: 2, until: "2026-11-16T12:00:00Z", next: "2026-11-14T09:00:00Z", ids: ["old-link", "new-link"] };
      await r.fallback();
    });
    await page.reload();
    await page.getByRole("button", { name: "End all 2 links" }).waitFor();
    // The first of the two runs out while the page is open; the first read of the rest fails and is tried again.
    shareOf()["shares"] = { count: 1, until: "2026-11-14T09:00:00Z", next: "2026-11-14T09:00:00Z", ids: ["old-link"] };
    let failed = 0;
    await page.route(/\/api\/chat\/threads\/t1$/, (r) => (failed++ === 0 ? r.fulfill({ status: 503, json: { error: "db_busy" } }) : r.fallback()));
    await page.clock.runFor(6 * 60_000);
    await until(() => failed > 0, "the links are read when the first runs out");
    await page.clock.runFor(61_000);
    await page.getByRole("button", { name: "End link", exact: true }).waitFor();
    // Another tab made one and ended one meanwhile: the answer after this one counts, not one more than the old number.
    await page.getByRole("button", { name: "Make a new link" }).click();
    await page.getByLabel("Password for the link").fill("long enough");
    await page.getByRole("button", { name: "Create link" }).click();
    await page.getByText("This is the only time the link is shown.", { exact: false }).waitFor();
    await page.getByRole("button", { name: "End all 2 links" }).waitFor();
    assert.equal(await page.locator(".copy-field, .chat-share-done input").count() > 0, true, "the new link stays on screen after the count was read");
    // All ended and one made in another tab: that one works, the one shown here does not.
    shareOf()["shares"] = { count: 1, until: "2026-11-16T13:00:00Z", next: "2026-11-09T12:20:00Z", ids: ["another-link"] };
    await page.reload();
    await page.getByRole("button", { name: "Make a new link" }).click();
    await page.getByLabel("Password for the link").fill("long enough");
    await page.unroute(/\/api\/chat\/messages\/[^/]+\/share$/);
    await page.getByRole("button", { name: "Create link" }).click();
    await page.getByText("This link has ended.", { exact: false }).waitFor();
    assert.equal(await page.getByRole("button", { name: /^Copy/ }).count(), 0);
    await page.getByRole("button", { name: "End link", exact: true }).waitFor();
    // Seven days on, nothing can be copied any more.
    delete shareOf()["shares"];
    await page.clock.fastForward(8 * 86_400_000);
    await page.getByRole("button", { name: "End link", exact: true }).waitFor({ state: "detached" });
    await sizes(page, "share-ended");
    await page.getByRole("button", { name: "Make a new link" }).click();
    await page.getByLabel("Password for the link").waitFor();
  }, { before: () => { ready(); sharedChat(); shareOf()["shares"] = { count: 2, until: "2026-11-14T09:00:00Z", next: "2026-11-09T12:05:00Z", ids: ["first-link", "old-link"] }; } });

  await check("States: with connecting switched off no account is called on or syncing", "app#connections", async (page) => {
    await page.getByText("Not syncing now", { exact: false }).first().waitFor();
    assert.equal(await page.locator(".account-entry").getByText(/^(On|Syncing)$/).count(), 0);
    await sizes(page, "accounts-off");
  }, { before: () => { ready(); automation.reset(scenario({ enabled: false, reason: "MEMRAIN_CONNECTORS_ENABLED is not set" })); } });
  await check("States: with background tasks off every task waits and none names a next run", "app#autonomy", async (page) => {
    await page.getByText("Waits: background tasks are off").first().waitFor();
    assert.deepEqual([...new Set(await page.locator('td[data-label="Next run"]').allTextContents())], ["—"]);
    await sizes(page, "tasks-off");
  }, { before: () => { ready(); const st = scenario(); st.daemons = { ...(st.daemons as object), scheduler: { enabled_here: false, leader: null } }; automation.reset(st); } });
  for (const [what, leader] of [["has not started", null], ["does not answer", { holder: "brain-1:42", tick_age_s: 900, live: false }]] as const) {
    await check(`States: a scheduler that ${what} leaves every task that is on waiting, with no next run`, "app#autonomy", async (page) => {
      await page.getByText("Waiting for the scheduler").first().waitFor();
      assert.equal(await page.locator('td[data-label="Status"] .status-cell').getByText("On", { exact: true }).count(), 0);
      assert.deepEqual([...new Set(await page.locator('td[data-label="Next run"]').allTextContents())], ["—"]);
      await page.getByRole("button", { name: /^Resume / }).first().waitFor();
      await sizes(page, `tasks-waiting-${leader === null ? "new" : "stale"}`);
    }, { before: () => { ready(); const st = scenario(); st.daemons = { ...(st.daemons as object), scheduler: { enabled_here: true, leader } }; automation.reset(st); } });
  }

  let saves: Saves = [];
  await check("States: a number that cannot be saved says why and what still counts, and a good one is saved", "app#notifications", async (page) => {
    const field = page.getByRole("spinbutton", { name: /Less than/ }).first();
    await field.fill("7.5");
    await field.press("Enter");
    await page.getByRole("alert").filter({ hasText: "Enter a whole number from 1 to 99. Nothing was changed: it is still 15." }).waitFor();
    assert.deepEqual([saves.length, await field.getAttribute("aria-invalid")], [0, "true"]);
    await sizes(page, "level-wrong");
    // The alert itself would use 15 for 0 and 99 for 100.
    for (const wrong of ["0", "100"]) {
      await field.fill(wrong);
      await field.press("Enter");
      await page.getByRole("alert").filter({ hasText: "Enter a whole number from 1 to 99." }).waitFor();
      assert.equal(saves.length, 0, wrong);
    }
    const gb = page.getByRole("spinbutton", { name: /Or less than/ });
    if (await gb.count() > 0) {
      await gb.fill("0");
      await gb.press("Enter");
      await page.getByRole("alert").filter({ hasText: "Enter a whole number of 1 or more." }).waitFor();
    }
    await field.fill("99");
    await field.press("Enter");
    await until(() => saves.length === 1, "the highest percentage is saved");
    assert.deepEqual(saves[0]!.changes.map((c) => [c.key, c.value]), [["MEMRAIN_ALERT_DISK_LOW_PERCENT", "99"]]);
  }, { before: () => { ready(); saves = settings(true, true); } });
  for (const [saved, used] of [["0", "15"], ["100", "99"]] as const) {
    await check(`States: a ${saved} saved before the limits existed shows the number the alert uses`, "app#notifications", async (page) => {
      assert.equal(await page.getByRole("spinbutton", { name: /Less than/ }).first().inputValue(), used);
    }, { before: () => { ready(); settings(true, true, { MEMRAIN_ALERT_DISK_LOW_PERCENT: { origin: "db", value: saved, dbValue: saved, dbRevision: 1 } }); } });
  }
  await check("States: a number that waits for a restart is told apart from the one in use", "app#notifications", async (page) => {
    const field = page.getByRole("spinbutton", { name: /Less than/ }).first();
    assert.equal(await field.inputValue(), "20");
    await page.getByText("15% now. 20% after restart.", { exact: true }).waitFor();
    await sizes(page, "level-waiting");
    await field.fill("7.5");
    await field.press("Enter");
    await page.getByRole("alert").filter({ hasText: "Enter a whole number from 1 to 99. Nothing was changed. 15% now. 20% after restart." }).waitFor();
    assert.equal(await page.getByText("it is still", { exact: false }).count(), 0);
  }, { before: () => { ready(); settings(true, true, { MEMRAIN_ALERT_DISK_LOW_PERCENT: { default: "15", dbValue: "20", dbRevision: 1, pendingRestart: true } }); } });
  await check("States: days and a time on a feature's page say what is wrong beside the field", "app#features/promises", async (page) => {
    const days = page.getByRole("spinbutton").first();
    await days.fill("0");
    await days.press("Enter");
    await page.getByRole("alert").filter({ hasText: /Choose 1 to \d+ days\. Nothing was changed: it is still \d+\./ }).waitFor();
    assert.equal(saves.length, 0);
    await sizes(page, "days-wrong");
    await days.fill("12");
    await days.press("Enter");
    await until(() => saves.length === 1, "the days were saved");
    assert.equal(saves[0]!.changes[0]!.value, "12");
  }, { before: () => { ready(); saves = settings(true, true); } });

  await check("States: days that wait for a restart are told apart from the ones in use on a feature's page", "app#features/promises", async (page) => {
    const days = page.getByRole("spinbutton").first();
    assert.equal(await days.inputValue(), "20");
    await days.fill("0");
    await days.press("Enter");
    await page.getByRole("alert").filter({ hasText: /Choose 1 to \d+ days\. Nothing was changed\. 10 now\. 20 after restart\./ }).waitFor();
  }, { before: () => { ready(); settings(true, true, { MEMRAIN_LOOPS_EXTRACT_DAYS: { default: "10", dbValue: "20", dbRevision: 1, pendingRestart: true } }); } });

  await check("States: the owner's saved questions are on the page of their switch", "app#features/overnight", async (page) => {
    const panel = page.getByRole("region", { name: "Saved questions" });
    await panel.getByText(/^Answered \d+\w ago\.$/).waitFor();
    await panel.getByText("You deleted its answer", { exact: false }).waitFor();
    await panel.getByText("The list is full. Waiting for a free place: Who pays?", { exact: false }).waitFor();
    await panel.getByText("Not asked since the update.", { exact: false }).waitFor();
    await sizes(page, "saved-questions");
    await panel.getByLabel("New question").fill("What did the bank say?");
    await panel.getByRole("button", { name: "Save question" }).click();
    await panel.getByText("Saved. It is answered in one of the next nights.").waitFor();
    await panel.getByText("Not answered yet.").waitFor();
    await panel.getByRole("button", { name: "Keep as it is: What is still open with the landlord?" }).click();
    await panel.getByText(/^Kept as it is, written \d+\w ago\.$/).waitFor();
    assert.equal(await panel.getByRole("button", { name: /^Answer again/ }).count(), 1, "a kept answer is not written again, a question that waits can be asked");
    await panel.getByRole("button", { name: "Remove: What did the bank say?" }).click();
    await panel.getByText("Removed. The page with its answer stays.").waitFor();
  }, { before: () => {
    ready(); settings(true, true);
    const q = (question: string, over: object) => ({ slug: `synthesis/${question.length}`, question, pinned: false, answered: false, removed: false, answered_at: null, quiet: false, ...over });
    automation.reset({ ...scenario(), questions: { waiting: ["Who pays?"], questions: [
      q("What is still open with the landlord?", { answered: true, answered_at: new Date(Date.now() - 2 * 86_400_000).toISOString() }), q("What is late?", { removed: true }),
      q("Who pays the rent?", { quiet: true }),
    ] } });
  } });
  await check("States: a setting this server does not have is said, not another one shown", "app#settings/q=MEMRAIN_AUTO_THINK_ANSWERS", async (page) => {
    await page.getByText("This setting is unavailable.", { exact: false }).waitFor();
    assert.equal(await page.locator(".setting-row").count(), 0);
    await sizes(page, "setting-unavailable");
    await page.getByRole("button", { name: "Show all settings" }).click();
    await page.locator(".settings-group").first().waitFor();
  }, { before: () => { ready(); settings(true, true, { MEMRAIN_AUTO_THINK: { doc: "Goes with MEMRAIN_AUTO_THINK_ANSWERS." } }); } });

  await check("States: the search page names Search quality as the place that decides how apps search", "app#search", async (page) => {
    const to = page.locator("main").getByRole("link", { name: "Search quality" });
    assert.equal(await to.getAttribute("href"), "#features/search-mode");
    assert.equal(await page.getByRole("radio").count(), 0);
    await sizes(page, "search-quality-link");
  }, { before: () => { ready(); settings(true, true); } });

  await check("States: the problem of an unread source opens that source, and one that is gone says so", "app#collections/inbox", async (page) => {
    const source = page.getByLabel("Source", { exact: true });
    await page.getByText("Choose who can read it. If nobody should", { exact: false }).waitFor();
    assert.equal(await source.inputValue(), "inbox");
    await sizes(page, "unread-source");
    await page.evaluate(() => { window.location.hash = "#collections/no-such-source"; });
    await page.getByText("The source this link was about is not here any more. Choose another one below.").waitFor();
    // The page showed "inbox" a moment ago: nothing is chosen, so nothing can be changed by mistake.
    assert.equal(await source.inputValue(), "");
    assert.equal(await page.getByRole("button", { name: /^Change who can read/ }).count(), 0);
    await sizes(page, "unread-source-gone");
    await source.selectOption("inbox");
    await page.getByRole("button", { name: /^Change who can read/ }).first().waitFor();
    assert.equal(await source.locator('option[value=""]').count(), 0);
  }, { before: ready });
  await check("States: a link to a source that is gone, on a server with no sources, offers to connect an account", "app#collections/no-such-source", async (page) => {
    await page.getByText("The source this link was about is not here any more.").waitFor();
    assert.equal(await page.getByText("Choose another one below", { exact: false }).count(), 0);
    await page.locator("main").getByRole("link", { name: "Connect an account" }).waitFor();
    await sizes(page, "unread-source-none");
  }, { before: () => { ready(); collections.reset({ ...switchedScenario(), sources: [] }); } });

  await check("States: Private senders says when it counts and who can mark older mail", "app#connections", async (page) => {
    await page.getByRole("tab", { name: "Private mail and retention" }).click();
    await page.getByText("After a restart, this applies to new and updated mail.", { exact: false }).waitFor();
    const tip = page.getByRole("button", { name: /private senders/i }).first();
    await tip.click();
    await page.getByText("To mark the mail that is already here too, run memrain connectors tiers on the server.", { exact: false }).waitFor();
    await sizes(page, "private-senders");
  }, { before: () => { ready(); automation.reset(scenario({ accounts: [account()] })); } });

  const fact = (id: string, text: string) => ({ id, fact: text, kind: "responsibility", confidence: 0.9, valid_from: "2026-11-01", valid_until: null, visibility: "world", source_slug: "notes/harbour", written_at: NOW });
  await check("States: a fact about a topic is forgotten after a question, and one the server does not offer has no button", "app#entity/people%2Fcora-lind", async (page) => {
    let facts = [fact("1", "Cora signs the lease for the harbour office."), fact("2", "Cora paints on Sundays.")];
    const posts: string[] = [];
    await page.route("**/admin/api/tool", (r) => {
      const { name } = r.request().postDataJSON() as { name: string };
      return r.fulfill({ json: { ok: true, data: name === "entity_recall" ? { page: { slug: "people/cora-lind", title: "Cora Lind" }, facts, timeline: [] } : { supersessions: [] } } });
    });
    await page.route("**/admin/api/facts/forgettable?ids=*", (r) => r.fulfill({ json: { ids: facts.filter((f) => f.id === "1").map((f) => Number(f.id)) } }));
    await page.route("**/admin/api/facts/*/forget", (r) => {
      posts.push(`${r.request().method()} ${new URL(r.request().url()).pathname}`);
      facts = facts.filter((f) => f.id !== "1");
      return r.fulfill({ json: { status: "forgotten", copies: 0 } });
    });
    await page.reload();
    const button = page.getByRole("button", { name: /^Forget: Cora signs/ });
    await button.waitFor();
    assert.equal(await page.getByRole("button", { name: /^Forget: / }).count(), 1);
    await sizes(page, "forget-topic");
    await button.click();
    const dialog = page.getByRole("dialog", { name: "Forget this fact about Cora Lind?" });
    await sizes(page, "forget-question");
    await dialog.getByRole("button", { name: "Forget", exact: true }).click();
    await page.getByText("Memrain forgot this fact.", { exact: true }).waitFor();
    await page.getByText("Cora signs the lease for the harbour office.").waitFor({ state: "detached" });
    assert.deepEqual(posts, ["POST /admin/api/facts/1/forget"]);
    await page.getByText("Cora paints on Sundays.").waitFor();
  }, { before: ready });

  // How it looks: sizes, edges and gaps, measured.
  const box = async (at: Locator) => (await at.boundingBox())!;
  const near = (a: number, b: number, what: string, by = 1) => assert.ok(Math.abs(a - b) <= by, `${what}: ${a} and ${b}`);

  await check("Look: buttons, fields and lists have one height and one typeface in every state", "app#agents", async (page) => {
    await page.locator("main h1").first().waitFor();
    const sizes = (small: boolean) => page.evaluate((sm) => {
      const s = sm ? " btn-sm" : "";
      const row = document.createElement("div");
      row.style.cssText = "display:flex;align-items:flex-start";
      row.innerHTML = `<button class="btn btn-primary${s}">Save</button><button class="btn btn-secondary${s}">Test</button><button class="btn btn-danger${s}">Delete</button>
        <button class="btn btn-primary${s}" disabled>Save</button><button class="btn btn-secondary${s}" disabled>Test</button><a class="btn btn-primary${s}" href="#x">Open</a><a class="btn btn-secondary${s}" href="#x">Open</a>
        ${sm ? "" : `<input value="a"><input type="search"><input type="date"><input type="time"><input type="number"><select><option>a</option></select>`}`;
      document.querySelector("main")!.prepend(row);
      const all = [...row.children].map((e) => ({ h: e.getBoundingClientRect().height, font: getComputedStyle(e).fontFamily }));
      row.remove();
      return { heights: [...new Set(all.map((x) => x.h))], fonts: [...new Set(all.map((x) => x.font))].length };
    }, small);
    assert.deepEqual(await sizes(false), { heights: [39], fonts: 1 });
    assert.deepEqual(await sizes(true), { heights: [30], fonts: 1 });
    await page.setViewportSize({ width: 375, height: 800 });
    assert.deepEqual(await sizes(false), { heights: [44], fonts: 1 });
    assert.deepEqual(await sizes(true), { heights: [44], fonts: 1 });
  }, { before: ready });

  await check("Look: the headings of the table of who reads what stand over their boxes", "app#collections", async (page) => {
    await page.getByRole("button", { name: "Show as a table" }).click();
    await page.locator("th.matrix-head").first().waitFor();
    const off = await page.locator(".matrix-table table").evaluate((t) => [...t.querySelectorAll("th.matrix-head")].map((th) => {
      const words = document.createRange();
      words.selectNodeContents(document.createTreeWalker(th, NodeFilter.SHOW_TEXT).nextNode()!);
      const [w, cell] = [words.getBoundingClientRect(), t.querySelectorAll("tbody tr")[0]!.children[(th as HTMLTableCellElement).cellIndex]!.firstElementChild!.getBoundingClientRect()];
      return Math.abs(w.left + w.width / 2 - cell.left - cell.width / 2);
    }));
    assert.ok(off.length > 0 && off.every((x) => x <= 2), JSON.stringify(off));
    assert.equal(await page.locator(".matrix-table thead th").first().evaluate((e) => getComputedStyle(e).textAlign), "left");
  }, { before: ready });

  await check("Look: an address in Connected accounts breaks after its @ only", "app#connections", async (page) => {
    const name = page.locator(".account-name.mono", { hasText: "contoso" }).first();
    await name.waitFor();
    for (const width of [1101, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      const lines = await name.evaluate((e) => {
        const text = document.createTreeWalker(e, NodeFilter.SHOW_TEXT), out: string[] = [];
        let top = -1;
        for (let n = text.nextNode(); n; n = text.nextNode()) for (let i = 0; i < n.textContent!.length; i++) {
          const r = document.createRange();
          r.setStart(n, i); r.setEnd(n, i + 1);
          const y = Math.round(r.getBoundingClientRect().top);
          if (y !== top) { out.push(""); top = y; }
          out[out.length - 1] += n.textContent![i];
        }
        return out;
      });
      assert.ok(lines.length === 1 || (lines.length === 2 && lines[0]!.endsWith("@")), `at ${width}: ${lines.join(" | ")}`);
    }
  }, { before: () => { ready(); automation.reset(tourAutomation()); collections.reset(tourCollections()); sharing.reset(tourSharing()); } });

  await check("Look: tables become cards before their buttons, facts or amounts leave the screen", "app#autonomy", async (page) => {
    for (const [hash, ready] of [["autonomy", "Tasks"], ["connections", "Connected accounts"], ["spend", "Spend"], ["access", "Rules"], ["agents", "Apps"]] as const) {
      await page.evaluate((h) => { window.location.hash = h; }, hash);
      await page.locator("main h1").filter({ hasText: ready }).first().waitFor();
      await page.waitForTimeout(200);
      for (const width of [820, 1024, 1100, 1101, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        assert.deepEqual((await crooked(page)).filter((x) => /hidden|sideways/.test(x)), [], `${hash} at ${width}`);
      }
      await page.setViewportSize({ width: 820, height: 900 });
      const labels = await page.locator(".stack-table tbody tr td[data-label]").evaluateAll((all) => all.filter((e) => (e as HTMLElement).offsetParent !== null).map((e) => getComputedStyle(e, "::before").content.length > 2));
      assert.ok(labels.every(Boolean), `${hash}: each fact keeps its label`);
    }
  }, { before: () => { ready(); automation.reset(scenario({ accounts: [account()] })); } });

  await check("Look: help in the head of a table stays in reach as cards, and a card reads its labels apart from its facts", "app#access", async (page) => {
    for (const [hash, names] of [["access", ["Only you"]], ["collections", ["Which apps read it"]]] as const) {
      await page.evaluate((h) => { window.location.hash = h; }, hash);
      if (hash === "collections") await page.getByRole("button", { name: "Show as a table" }).click();
      for (const width of [375, 820, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        for (const name of names) {
          const tip = page.locator(".stack-table thead").getByRole("button", { name: `About ${name}`, exact: true });
          await tip.click();
          await page.locator(`[id="${await tip.getAttribute("aria-controls")}"]`).waitFor({ state: "visible" });
          await page.keyboard.press("Escape");
        }
        assert.deepEqual((await crooked(page)).filter((x) => /sideways/.test(x)), [], `${hash} at ${width}`);
        if (width < 1000) assert.ok((await page.locator(".stack-table tbody").first().ariaSnapshot()).includes(": "), `${hash} at ${width}: labels`);
      }
      await sizes(page, `head-help-${hash}`);
    }
  }, { before: ready });

  await check("Look: Connected accounts has one list of its sections on a phone, as every other page", "app#connections", async (page) => {
    await page.locator("main h1").first().waitFor();
    assert.equal(await page.locator(".tabs-page").isVisible(), false);
    const pick = page.getByLabel("Section", { exact: true });
    const last = (await pick.locator("option").allTextContents()).at(-1)!;
    await pick.selectOption({ label: last });
    assert.equal(await pick.locator("option:checked").textContent(), last);
    assert.equal(await page.locator(".tabs-page [aria-selected=true]").textContent(), last);
  }, { viewport: { width: 375, height: 800 }, before: ready });

  const tops = (at: Locator) => at.evaluateAll((all) => all.map((e) => Math.round(e.getBoundingClientRect().top)));
  await check("Look: the cards of Total on Spend are equally wide and fill the row", "app#spend", async (page) => {
    const cards = page.locator(".metrics > .metric");
    await cards.nth(3).waitFor();
    for (const size of SIZES) {
      await page.setViewportSize(size);
      const [row, all] = [await box(page.locator(".metrics")), await Promise.all((await cards.all()).map(box))];
      for (const c of all) near(c.width, all[0]!.width, `one width at ${size.width}`);
      near(all[1]!.x + all[1]!.width > all[0]!.x + all[0]!.width ? Math.max(...all.map((c) => c.x + c.width)) : 0, row.x + row.width, `no hole at the right at ${size.width}`);
    }
  }, { before: ready });

  await check("Look: the bar of an app's daily limit keeps its length, and its label one line", "app#spend", async (page) => {
    const cell = page.locator("td.bar-col:has(.bar-with-label)").first();
    await cell.waitFor();
    for (const size of SIZES) {
      await page.setViewportSize(size);
      const bar = (await box(cell.locator(".bar"))).width;
      assert.ok(bar >= 60, `the bar is ${bar} px long at ${size.width}`);
      if (size.width > 1100) continue;
      const height = (await box(cell)).height;
      assert.ok(height < 30, `the label stands on one line at ${size.width}: the cell is ${height} px high`);
    }
  }, { before: ready });

  await check("Look: the fields of Email stand in columns and both services say Not set up", "app#services", async (page) => {
    const form = page.locator("form.email-form");
    await form.waitFor();
    const lefts = await form.locator("input, select").evaluateAll((all) => all.map((e) => Math.round(e.getBoundingClientRect().left)));
    const widths = await form.locator("input, select").evaluateAll((all) => all.map((e) => Math.round(e.getBoundingClientRect().width)));
    const first = new Set(lefts.slice(0, lefts.findIndex((x, i) => i > 0 && x === lefts[0])));
    assert.ok(lefts.every((x) => first.has(x)), `each field under one of the first row: ${lefts.join(", ")}`);
    assert.equal(new Set(widths).size, 1, `one width: ${widths.join(", ")}`);
    const cut = await form.locator("input").evaluateAll((all) => (all as HTMLInputElement[]).filter((e) => {
      const s = getComputedStyle(e), pen = document.createElement("canvas").getContext("2d")!;
      pen.font = s.font;
      return pen.measureText(e.placeholder).width > e.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
    }).map((e) => e.placeholder));
    assert.deepEqual(cut, [], "every example fits its field");
    assert.equal(await page.locator(".badge", { hasText: "Not set up" }).count(), 2);
  }, { before: () => { ready(); automation.reset(scenario()); } });

  await check("Look: figures of one row stand on one line, whatever the length of their labels", "app#overview", async (page) => {
    const figures = page.locator(".value-grid .value-figure");
    await figures.first().waitFor();
    for (const width of [1101, 1280, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const [rows, at] = [await tops(page.locator(".value-grid > div")), await tops(figures)];
      const offs = rows.map((r, i) => [r, at[i]! - r] as const);
      for (const [row, off] of offs) assert.equal(off, offs.find(([r]) => r === row)![1], `at ${width}: ${JSON.stringify(offs)}`);
    }
  }, { before: ready });

  await check("Look: the counts of Status and what went wrong with them do not cover each other", "app#activity", async (page) => {
    await page.route("**/admin/api/full-stats*", (r) => r.fulfill({ status: 500, json: { error: "internal_error" } }));
    await page.reload();
    const retry = page.locator(".corpus-retry");
    await retry.waitFor();
    for (const size of SIZES) {
      await page.setViewportSize(size);
      const [button, cells] = [await box(retry), await Promise.all((await page.locator(".corpus-cell").all()).map(box))];
      near(cells[2]!.y, cells[0]!.y, `one row at ${size.width}`);
      assert.ok(cells.every((c) => button.y >= c.y + c.height - 1), `below the counts at ${size.width}`);
    }
  }, { before: ready });

  await check("Look: a dialog closes at its lower right, and its choices keep off the field above", "app#collections", async (page) => {
    const box = page.locator(".modal").last();
    const corner = async (name: string, last: string) => {
      await box.getByRole("button", { name: last, exact: true }).waitFor();
      const at = await box.evaluate((m) => {
        const b = [...m.querySelectorAll("button")].filter((x) => x.offsetParent !== null).at(-1)!, pad = parseFloat(getComputedStyle(m).paddingRight);
        return { text: b.textContent!.trim(), off: Math.abs(m.getBoundingClientRect().left + m.clientWidth - pad - b.getBoundingClientRect().right) };
      });
      assert.equal(at.text, last, name);
      assert.ok(at.off <= 2, `${name}: ${at.off} px from its right edge`);
    };
    await page.getByRole("button", { name: "New collection" }).click();
    await corner("New collection", "Create");
    const gap = await box.evaluate((m) => m.querySelector("legend")!.getBoundingClientRect().top - m.querySelector("input")!.getBoundingClientRect().bottom);
    assert.ok(gap >= 12, `${gap} px between the name and the choices`);
    await page.keyboard.press("Escape");
    await page.getByLabel("Source", { exact: true }).selectOption({ label: "Work sharepoint" });
    await page.getByRole("button", { name: "Change who can read", exact: true }).click();
    await corner("Who can read", "Close");
    await box.getByRole("checkbox", { name: /^chatgpt/ }).click();
    await corner("What changes", "Apply change");
  }, { before: ready });

  await check("Look: an i in the head of a table stays beside its last word", "app#access", async (page) => {
    for (const hash of ["access", "collections"]) {
      await page.evaluate((h) => { window.location.hash = h; }, hash);
      if (hash === "collections") await page.getByRole("button", { name: "Show as a table" }).click();
      const heads = page.locator(".stack-table thead th:has(.info)");
      await heads.first().waitFor();
      for (const width of [1101, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        const alone = await heads.evaluateAll((all) => all.filter((th) => {
          const r = document.createRange();
          r.setStart(th, 0); r.setEndBefore(th.querySelector(".info")!);
          const lines = [...r.getClientRects()].filter((x) => x.width > 1);
          return th.querySelector(".info")!.getBoundingClientRect().top > lines.at(-1)!.bottom - 4;
        }).map((th) => th.textContent!.slice(0, 40)));
        assert.deepEqual(alone, [], `${hash} at ${width}`);
      }
    }
  }, { before: ready });

  await check("Look: an empty Ask fits the window and the sections of Library fit one line on a tablet", "app#ask", async (page) => {
    await page.getByRole("button", { name: "Send" }).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight) <= 0, "nothing to scroll to");
    const bar = page.locator(".chat-composer-bar");
    const [model, send] = [await bar.locator("select").boundingBox(), await bar.getByRole("button", { name: "Send" }).boundingBox()];
    assert.ok(Math.abs(model!.y + model!.height / 2 - send!.y - send!.height / 2) <= 2, "Send stands beside the model");
    await page.setViewportSize({ width: 820, height: 900 });
    await page.evaluate(() => { window.location.hash = "#pages"; });
    const items = page.locator(".subnav-item");
    await items.filter({ hasText: "Pages" }).waitFor();
    assert.equal(new Set(await tops(items)).size, 1);
  }, { viewport: { width: 1280, height: 900 }, before: ready });

  await check("Take along: the pages are downloaded as one file, and a file that broke off is not saved", "app#me", async (page) => {
    const zip = new ZipWriter();
    const files = Buffer.concat([await zip.file("a.md", "text", new Date(NOW)), await zip.file("manifest.json", "{}", new Date(NOW))]);
    const whole = Buffer.concat([files, zip.end()]);
    const answers: Array<(r: Route) => Promise<void>> = [
      (r) => r.fulfill({ body: whole.subarray(0, -30), contentType: "application/zip" }),
      // Its list of files is gone, its last bytes are there.
      (r) => r.fulfill({ body: Buffer.concat([files, whole.subarray(-22)]), contentType: "application/zip" }),
      (r) => r.abort("connectionreset"),
      (r) => r.fulfill({ status: 409, json: { error: "download_running", message: "A download of your pages is still running. Wait until it ends, then start again." } }),
      (r) => r.fulfill({ body: whole, contentType: "application/zip" }),
    ];
    const methods: string[] = [];
    await page.route("**/admin/api/pages/download", (r) => { methods.push(r.request().method()); return answers.shift()!(r); });
    const saved: string[] = [];
    page.on("download", (d) => saved.push(d.suggestedFilename()));
    const box = page.locator("section.panel").filter({ has: page.getByRole("heading", { name: /^Download the pages/ }) });
    await box.getByText("Every page in Memrain.", { exact: true }).waitFor();
    const go = box.getByRole("button", { name: "Download the pages", exact: true });
    for (const words of [/stopped before it was complete, so nothing was saved/, /stopped before it was complete, so nothing was saved/, /stopped before it was complete, so nothing was saved/, /^A download of your pages is still running/]) {
      await go.click();
      await box.getByRole("alert").filter({ hasText: words }).waitFor();
    }
    assert.deepEqual(saved, []);
    await sizes(page, "take-along-error");
    const [file] = await Promise.all([page.waitForEvent("download"), go.click()]);
    assert.match(file.suggestedFilename(), /^memrain-pages-\d{4}-\d\d-\d\d\.zip$/);
    await box.getByText("Your browser started the download.", { exact: true }).waitFor();
    assert.equal(await box.getByRole("alert").count(), 0);
    assert.deepEqual([saved.length, ...methods], [1, "POST", "POST", "POST", "POST", "POST"]);
    await sizes(page, "take-along");
  }, { before: ready });

  await check("Get started offers the own morning message beside its steps, and turns nothing on", "app#overview", async (page) => {
    const list = page.locator("section").filter({ has: page.getByRole("heading", { name: /^Get started/ }) }).last();
    const link = list.getByRole("link", { name: "Choose it in My settings" });
    await link.waitFor();
    assert.equal(await link.getAttribute("href"), "#me");
    assert.equal(await list.locator("ol a", { hasText: "Choose it in My settings" }).count(), 0, "it is no step");
    await list.getByLabel(/^\d of 6 steps done$/).waitFor();
    await sizes(page, "optional-morning");
    const changes: string[] = [];
    page.on("request", (r) => { if (r.method() !== "GET" && !r.url().endsWith("/admin/api/tool")) changes.push(r.url()); });
    await link.click();
    await page.getByRole("heading", { level: 1, name: "My settings" }).waitFor();
    await page.getByRole("button", { name: "Morning digest", exact: true }).waitFor();
    assert.deepEqual(changes, []);
  }, { before: ready });

  ready();
  chat.reset(chatScenario());
  settings(true, false);
}
