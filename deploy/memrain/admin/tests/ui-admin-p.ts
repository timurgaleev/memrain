// "Who can read what", its Rules, and what waits under To review.
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Page } from "playwright";
import { automation, scenario } from "./automation-server.ts";
import { collections, switchedScenario } from "./collections-server.ts";
import { sharing, sharingScenario } from "./team-server.ts";

type Check = (name: string, view: string, body: (page: Page) => Promise<void>, opts?: { viewport?: { width: number; height: number }; before?: () => void }) => Promise<void>;

const PHONE = { width: 375, height: 800 };
const setUp = (overview = switchedScenario) => () => {
  sharing.reset(sharingScenario());
  collections.reset(overview());
  automation.reset(scenario());
};

export async function adminReadersChecks(check: Check, shots: string): Promise<void> {
  const fits = async (page: Page, name: string) => {
    for (const size of [{ width: 1280, height: 900 }, PHONE]) {
      await page.setViewportSize(size);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${name}: no sideways scroll at ${size.width}`);
      if (shots !== "") await page.screenshot({ path: join(shots, `${name}-${size.width}.png`), fullPage: true });
    }
  };

  await check("Who can read what: one sentence for a source, and a tick shows who gains before anything is saved", "app#collections", async (page) => {
    await page.getByLabel("Source", { exact: true }).selectOption({ label: "Work sharepoint" });
    await page.getByText("Work sharepoint can be read by 1 app. An app without limits may read it too: cli.", { exact: true }).waitFor();
    await fits(page, "who-can-read-what");
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByRole("button", { name: "Change who can read", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Who can read Work sharepoint" });
    assert.equal(await dialog.getByRole("checkbox", { name: /^claude-web/ }).isChecked(), true);
    assert.equal(await dialog.getByRole("checkbox", { name: /^(Everyone|Tom)/ }).count(), 0, "apps only");
    await dialog.getByRole("checkbox", { name: /^chatgpt/ }).click();
    const confirm = page.getByRole("dialog", { name: "Let chatgpt read Work?" });
    await confirm.getByRole("list", { name: "Who starts reading" }).getByText("chatgpt", { exact: false }).waitFor();
    assert.deepEqual(collections.posts, [{ path: "/admin/api/collections/work/grant", body: { grantee: { kind: "token", id: "chatgpt" }, dry_run: true } }]);
    // Escape closes only the question; the list of readers stays, and its tick did not move.
    await page.keyboard.press("Escape");
    await confirm.waitFor({ state: "detached" });
    assert.equal(await dialog.getByRole("checkbox", { name: /^chatgpt/ }).isChecked(), false);
    await page.keyboard.press("Escape");
    assert.equal(await page.getByLabel("Show", { exact: true }).count(), 0, "sources only, nobody to pick");
  }, { before: setUp() });

  await check("Who can read what: 120 sources are searched and paged, a loose one comes first, and the table is for a wide screen", "app#collections", async (page) => {
    await page.getByText("1 source waits for you to choose who can read it.", { exact: false }).waitFor();
    assert.equal(await page.getByRole("button", { name: /^(Choose|Show) who can read / }).count(), 50);
    assert.equal(await page.getByRole("button", { name: /^(Choose|Show) who can read / }).first().getAttribute("aria-label"), "Choose who can read Inbox");
    await page.getByLabel("Find a source or an app").fill("archive 117");
    await page.getByRole("button", { name: "Show who can read Archive 117" }).click();
    await page.getByText("Archive 117 can be read by 1 app.", { exact: false }).waitFor();
    await page.getByRole("button", { name: "Show as a table" }).click();
    await page.getByRole("heading", { name: /^Which apps read which collections/ }).waitFor();
    await page.getByRole("button", { name: "Back to one sentence at a time" }).click();
    await page.setViewportSize(PHONE);
    assert.equal(await page.getByRole("button", { name: "Show as a table" }).isVisible(), false);
  }, { before: setUp(() => {
    const s = switchedScenario() as { sources: unknown[]; collections: Array<{ id: string; sources: unknown[] }> };
    const more = Array.from({ length: 119 }, (_, i) => ({ id: `archive-${i + 1}`, kind: "drive" }));
    s.collections.find((c) => c.id === "work")!.sources.push(...more);
    s.sources.push(...more.map((x) => ({ ...x, collection_id: "work", also: [] })));
    return s as unknown as ReturnType<typeof switchedScenario>;
  }) });

  await check("Who can read what: a failed check of what only you read is said, never shown as nobody", "app#collections", async (page) => {
    await page.route("**/admin/api/sharing", (r) => r.fulfill({ status: 503, json: { error: "down" } }));
    await page.reload();
    await page.getByRole("alert").getByText("Memrain could not check which sources only you read", { exact: false }).waitFor();
  }, { before: setUp() });

  await check("Rules: a source by its name, without words from inside Memrain", "app#access", async (page) => {
    await page.getByRole("heading", { name: "Limits on one source", exact: true }).waitFor();
    await page.getByRole("button", { name: "Only you for Docs: off. Turn on" }).waitFor();
    assert.doesNotMatch(await page.locator("main").innerText(), /\bbrain\b|\bMCP\b|\bchats?\b|daemon|member:|group:/i);
    await fits(page, "rules");
  }, { before: setUp() });

  await check("Who can read what: a server that could not read its collections says so, and the page stands", "app#collections", async (page) => {
    await page.getByText("Who can read what can't be shown right now", { exact: false }).waitFor();
    await page.getByRole("heading", { level: 1, name: "Who can read what" }).waitFor();
  }, { before: setUp(() => ({ model: "collections", revision: 1, known: false, reason: "The collection tables could not be read." })) });

  await check("To review: nothing waiting and not loaded are two different sentences", "app#approvals", async (page) => {
    await page.getByText("Nothing is waiting.", { exact: false }).first().waitFor();
    await fits(page, "to-review");
    await page.route("**/admin/api/write-gate/rows*", (r) => r.fulfill({ status: 503, json: { error: "down" } }));
    await page.reload();
    await page.getByRole("button", { name: "Retry" }).first().waitFor();
    assert.equal(await page.getByText("Nothing is waiting. A fact", { exact: false }).count(), 0);
  }, { before: setUp() });
}
