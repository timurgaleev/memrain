// The System pages (Tasks, Problems, Security, Services, All settings and the pages for experts).
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Page } from "playwright";
import { automation, scenario } from "./automation-server.ts";

type Check = (name: string, view: string, body: (page: Page) => Promise<void>, opts?: { viewport?: { width: number; height: number }; before?: () => void }) => Promise<void>;

const PHONE = { width: 375, height: 800 };
const NOW = "2026-11-09T09:00:00Z";
const setUp = () => automation.reset(scenario());

const job = (id: string, kind: string, status: string, error_code: string | null = null) => ({ id, kind, status, retry_count: 0, error_code, created_at: NOW, finished_at: status === "pending" ? null : NOW });
const JOBS = {
  counts: [{ status: "failed", n: 5 }, { status: "pending", n: 1 }, { status: "succeeded", n: 900 }],
  recent: [job("1", "connector_sync", "succeeded"), job("2", "connector_sync", "failed", "timeout"), job("3", "embed", "pending")],
  kinds: ["connector_sync", "embed"],
};
const jobs = (page: Page) => page.route("**/admin/api/jobs/watch*", (r) => {
  const kind = new URL(r.request().url()).searchParams.get("kind");
  return r.fulfill({ json: kind === null ? JOBS : { ...JOBS, counts: [{ status: "failed", n: 5 }], recent: JOBS.recent.filter((j) => j.kind === kind) } });
});

const problem = (id: number, kind: string, ref: string) => ({
  id, source_id: "default", kind, ref, label: null, link: "#notifications", hint: "What to do.", created_at: NOW, reopened_at: null, resolved_at: null, read_at: null, generation: 1, deliveries: [],
});
const problems = (list: unknown[]) => ({
  summary: { open: list.length, unread: 0, by_kind: {} }, webhook: { state: "off" }, external_delivery: true, notifications: list, total: list.length, next_cursor: null,
  digest: { on: true, blocker: null, to: ["telegram"], last_sent_at: NOW, next_at: NOW },
});

const chat = { link_id: "a", state: "approved", member_id: null, member_name: null, chat_id: "42", label: "Owner chat", requested_at: NOW, approved_at: NOW, last_message_at: NOW };
const TELEGRAM = {
  bot: { configured: true, bot_username: "acme_bot", enabled: true, notify: true, connected: true, connected_at: NOW, last_update_at: NOW, last_error: null },
  webhook: { state: "ok", pending_update_count: 0 }, chats: [chat], chats_total: 1, chats_next_cursor: null, used_links: [],
  vault: { ready: true, reason: null }, public_url: true,
};

export async function adminSystemChecks(check: Check, shots: string): Promise<void> {
  const fits = async (page: Page, name: string) => {
    for (const size of [{ width: 1280, height: 900 }, PHONE]) {
      await page.setViewportSize(size);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${name}: no sideways scroll at ${size.width}`);
      if (shots !== "") await page.screenshot({ path: join(shots, `${name}-${size.width}.png`), fullPage: true });
    }
  };

  await check("Tasks: a #jobs link opens the runs that failed or wait, scrolled to, and the list agrees with its counts", "app#jobs/connector_sync", async (page) => {
    await jobs(page);
    await page.reload();
    await page.getByRole("heading", { level: 1, name: /^Tasks/ }).waitFor();
    const part = page.getByRole("heading", { name: /^Runs that failed or wait/ });
    await part.waitFor();
    assert.equal(await page.getByLabel("Kind of work").inputValue(), "connector_sync");
    await page.getByText("It took too long.").waitFor();
    await page.getByText("4 older runs that failed or wait are not shown: this list covers the latest runs only.").waitFor();
    await page.waitForFunction(() => {
      const h = [...document.querySelectorAll("h2")].find((x) => x.textContent?.startsWith("Runs that failed"));
      return h !== undefined && h.getBoundingClientRect().top >= 0 && h.getBoundingClientRect().top < window.innerHeight;
    });
    await page.getByLabel("Kind of work").selectOption("");
    await page.waitForFunction(() => window.location.hash === "#jobs");
    await page.getByRole("rowheader", { name: /^Embed/ }).waitFor();
    assert.equal(await page.getByRole("cell", { name: "Done", exact: true }).count(), 0, "a run that went well is not under failed or waiting");
    await page.getByRole("button", { name: "All latest" }).click();
    await page.getByRole("cell", { name: "Done", exact: true }).waitFor();
    await fits(page, "tasks");
  }, { before: setUp });

  await check("Tasks: opened from the menu, the failed runs stay closed and each task says what it does", "app#autonomy", async (page) => {
    await jobs(page);
    await page.reload();
    await page.getByText("5 failed, 1 waiting", { exact: true }).waitFor();
    assert.equal(await page.getByLabel("Kind of work").isVisible(), false);
    await page.getByText("Reads what is new in the connected accounts.", { exact: true }).waitFor();
    await page.getByRole("region", { name: "Spending limits" }).waitFor();
  }, { before: setUp });

  await check("Problems: each one opens the page that holds its fix, with your digest and what was set aside below", "app#notifications", async (page) => {
    await page.route("**/admin/api/notifications?*", (r) => r.fulfill({ json: problems([
      problem(1, "telegram_webhook_lost", ""), problem(2, "client_secret_ending", "microsoft"), problem(3, "write_gate_hold", ""), problem(4, "webhook_failing", ""), problem(5, "email_bouncing", ""),
      problem(6, "folder_stopped", "offline:team-drive"),
    ]) }));
    await page.reload();
    await page.getByRole("heading", { level: 1, name: /^Problems/ }).waitFor();
    await page.getByText("Folder team-drive", { exact: false }).first().waitFor();
    for (const [name, href] of [["Open Services", "#services"], ["Open Connected accounts", "#connections/providers"], ["Open To review", "#approvals"], ["Open My settings", "#me"]] as const) {
      assert.equal(await page.getByRole("link", { name, exact: true }).first().getAttribute("href"), href);
    }
    await page.getByRole("heading", { name: "Where problems are sent" }).waitFor();
    await page.getByText("Morning digest:", { exact: false }).first().waitFor();
    await page.getByText("What Memrain set aside", { exact: false }).first().waitFor();
    await fits(page, "problems");
  }, { before: setUp });

  await check("Problems: nothing wrong and not checked are two different sentences", "app#notifications", async (page) => {
    let fails = true;
    await page.route("**/admin/api/notifications?*", (r) => (fails ? r.fulfill({ status: 503, json: { error: "down" } }) : r.fulfill({ json: problems([]) })));
    await page.reload();
    await page.getByText("We could not check for problems.", { exact: true }).waitFor();
    assert.equal(await page.getByText("Everything is working.", { exact: false }).count(), 0);
    fails = false;
    // The list of items deleted for good failed too and has a button of its own.
    await page.getByRole("button", { name: "Try again" }).first().click();
    await page.getByText(/^Everything is working\. Last checked /).waitFor();
    assert.equal(await page.getByText("We could not check for problems.", { exact: true }).count(), 0);
  }, { before: setUp });

  await check("Services: the bot, your own chat and the mail server, and no switch for other people's chats", "app#services", async (page) => {
    await page.route("**/admin/api/telegram", (r) => r.fulfill({ json: TELEGRAM }));
    await page.reload();
    await page.getByRole("button", { name: "Unlink Owner chat" }).waitFor();
    await page.getByRole("button", { name: "Link my Telegram" }).waitFor();
    assert.equal(await page.getByRole("link", { name: "Where problems are sent" }).getAttribute("href"), "#notifications");
    assert.equal(await page.getByRole("checkbox", { name: /own chats/ }).count(), 0);
    await fits(page, "services");
  }, { before: setUp });

  await check("Security: how long this browser stays signed in is 12 hours until it is changed, from 1 to 30 days", "app#security", async (page) => {
    const sent: Array<Array<{ key: string; value: string | null }>> = [];
    page.on("request", (r) => { if (r.method() === "POST" && r.url().endsWith("/admin/api/settings")) sent.push((r.postDataJSON() as { changes: typeof sent[number] }).changes); });
    const panel = page.getByRole("region", { name: "Stay signed in" });
    const days = panel.getByLabel("Stay signed in for");
    await days.waitFor();
    await panel.getByText("Empty the field to go back to 12 hours after a passkey sign-in.", { exact: true }).waitFor();
    await fits(page, "security");
    await days.fill("31");
    await days.press("Enter");
    await panel.getByRole("alert").getByText("Choose 1 to 30 days. Nothing was changed.").waitFor();
    assert.deepEqual(sent, []);
    await days.fill("14");
    await days.press("Enter");
    for (let i = 0; i < 40 && sent.length === 0; i++) await page.waitForTimeout(25);
    assert.deepEqual(sent[0]?.map((c) => [c.key, c.value]), [["MEMRAIN_STAY_SIGNED_IN_DAYS", "14"]]);
  }, { before: setUp });

  await check("Services: the VoiceNotes link in use can be seen, and is replaced only after a second yes", "app#services", async (page) => {
    const card = page.locator("section.panel").filter({ has: page.getByRole("heading", { name: "VoiceNotes", exact: true }) }), link = card.getByRole("textbox", { name: "VoiceNotes link" });
    await card.getByRole("button", { name: "Show the link" }).click();
    await link.waitFor();
    assert.match(await link.inputValue(), /mwh_x{43}$/);
    await card.getByRole("button", { name: "Hide the link" }).click();
    await card.getByRole("button", { name: "Replace the link" }).click();
    await card.getByText("The link you use now stops working 60 minutes after this.", { exact: false }).waitFor();
    await card.scrollIntoViewIfNeeded();
    await fits(page, "admin-services-voicenotes");
    await card.getByRole("button", { name: "Cancel" }).click();
    assert.deepEqual(automation.state.webhookPosts, ["link"], "one press replaces nothing");
    await card.getByRole("button", { name: "Replace the link" }).click();
    await card.getByRole("button", { name: "Replace it now" }).click();
    await page.getByText("VoiceNotes link replaced.", { exact: false }).waitFor();
    assert.deepEqual(automation.state.webhookPosts, ["link", "rotate"]);
  }, { before: () => {
    setUp();
    automation.state.webhooks = [{ integration: "voicenotes", state: "active", source_id: "default", created_at: NOW, rotated_at: null, last_used_at: null, revoked_at: null, previous_valid_until: null, link: "kept" }];
  } });

  await check("The other System pages say what they are for in plain words, and no link leads nowhere", "app#settings", async (page) => {
    for (const [hash, title] of [["settings", "All settings"], ["log", "Calls by apps"], ["predictions", "Predictions"], ["labelling", "Labelling"], ["activity", "Status"], ["glossary", "Glossary"]] as const) {
      await page.evaluate((h) => { window.location.hash = h; }, hash);
      await page.locator("main h1").filter({ hasText: title }).waitFor();
      const intro = await page.locator("main .page-intro").innerText();
      assert.doesNotMatch(intro, /\bbrain\b|\bMCP\b|daemon/i);
      assert.equal(await page.locator('main a[href="#setup"]').count(), 0, `${hash}: #setup is not a page any more`);
    }
    await page.locator("dt").filter({ hasText: /^Who can read what$/ }).waitFor();
  }, { before: setUp });
}
