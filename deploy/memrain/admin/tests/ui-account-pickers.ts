// What an account reads, and what happens to the stored pages of what it stops
// reading: every picker of components/account over the fake in automation-server.ts.
import assert from "node:assert/strict";
import type { Page } from "playwright";
import { pickersFor } from "../src/components/account/pickers.ts";
import { account, automation, OWNER, scenario, type AutomationState, type PickerState } from "./automation-server.ts";

type Check = (name: string, view: string, body: (page: Page) => Promise<void>, opts?: { viewport?: { width: number; height: number }; before?: () => void }) => Promise<void>;
type Shoot = (page: Page, name: string) => Promise<void>;

const kinds = (provider: string, services: string[], status = "active") => pickersFor({ provider, services, status }).map((p) => p.kind);
assert.deepEqual(kinds("google", ["gmail", "calendar", "drive"]), ["calendars", "shared-drives", "drive-folders"]);
assert.deepEqual(kinds("microsoft", ["outlook_mail"]), ["mail-folders"]);
assert.deepEqual(kinds("microsoft", ["teams_chat"]), ["teams-chats"]);
assert.deepEqual(kinds("microsoft", ["onedrive", "sharepoint"]), ["sharepoint-sites", "ms-folders"]);
assert.deepEqual(kinds("slack", ["slack"]), ["channels"]);
assert.deepEqual(kinds("slack", ["slack_user"]), ["channels"]);
assert.deepEqual(kinds("github", ["github"]), ["repos"]);
assert.deepEqual(kinds("google", ["gmail"]), []);
assert.deepEqual(kinds("google", ["calendar"], "needs_reconnect"), []);

const PATH = `/admin/api/connectors/accounts/${account().id}`;
const TEAM = "contoso.sharepoint.com,11111111-1111-4111-8111-aaaaaaaaaaa1,22222222-2222-4222-8222-bbbbbbbbbbb2";
/** One account of these services, and what is stored of what it reads. */
function start(provider: string, services: string[], pickers: Partial<PickerState> = {}, more: (s: AutomationState) => void = () => {}): void {
  const next = scenario({ accounts: [account({ provider, services, credential: null })] });
  Object.assign(next.pickers, pickers);
  more(next);
  automation.reset(next);
}
const fits = async (page: Page) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no sideways scroll");
const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" });

export async function accountPickerChecks(check: Check, shoot: Shoot, manage: (page: Page, label: string) => Promise<void>): Promise<void> {
  const open = async (page: Page, what: string) => {
    await manage(page, OWNER);
    await button(page, `Choose ${what} for ${OWNER}`).click();
  };
  /** The picker with its question on both widths, without sideways scrolling. */
  const picture = async (page: Page, name: string) => {
    await shoot(page, name);
    await page.setViewportSize({ width: 375, height: 800 });
    await fits(page);
    await page.setViewportSize({ width: 1280, height: 800 });
  };

  // Each list asks the same way: the row to untick, the id the server knows it by, and what the save says of the rest.
  for (const [what, provider, services, row, id, save, body, path, prepare] of [
    ["calendars", "google", ["calendar"], /^Holidays/, "holidays@group.calendar.example.test", "Save calendars", { calendars: [] }, "calendars", undefined],
    ["channels", "slack", ["slack"], /^#general/, "C0GENERAL1", "Save channels", { channels: [] }, "channels", (s: AutomationState) => { s.channels.channels[0]!.selected = true; }],
    ["conversations", "slack", ["slack_user"], /^Ben Okafor/, "D0OWNERBEN", "Save conversations", { exclude: ["G0SECRET01", "D0OWNERBEN"] }, "channels", undefined],
    ["Teams chats", "microsoft", ["teams_chat"], /^Launch crew/, "19:launch", "Save chats", { exclude: ["19:launch"] }, "teams-chats", undefined],
    ["SharePoint sites", "microsoft", ["sharepoint"], /^Team/, TEAM, "Save sites", { sites: [] }, "sharepoint-sites", undefined],
    ["repositories", "github", ["github"], /^acme\/widgets/, "acme/widgets", "Save repositories", { repos: [] }, "repos", (s: AutomationState) => { s.repos.repos[0]!.selected = true; }],
    ["shared drives", "google", ["drive"], /^Engineering/, "0AEngineeringDrive1", "Save shared drives", { drives: ["0ASalesDrive2"] }, "shared-drives", undefined],
  ] as const) {
    await check(`Account picker: ${what} left out ask about their stored pages, keep them first, and count again when the number changed`, "connections", async (page) => {
      start(provider, [...services], { stored: { [id]: 12 }, grow: 3, atOnce: 10 }, prepare);
      await open(page, what);
      const tick = page.getByRole("checkbox", { name: row });
      if (what === "shared drives") await page.getByRole("radio", { name: "Only the ticked shared drives" }).check();
      await tick.uncheck();
      await button(page, save).click();
      const ask = page.locator(".leave-ask");
      await ask.getByText("12 pages from it are in Memrain now.", { exact: false }).waitFor();
      assert.equal(await ask.getByRole("button", { name: /^(Keep|Remove)/ }).first().textContent(), "Keep the pages");
      assert.equal(await ask.evaluate((e) => e === document.activeElement), true, "the question has the focus");
      assert.deepEqual(automation.posts, [], "nothing is saved before the answer");
      await picture(page, `left-out-${path}${what === "conversations" ? "-own" : ""}`);
      await button(page, "Back").click();
      assert.equal(await button(page, save).evaluate((e) => e === document.activeElement), true, "Save has the focus again");
      await button(page, save).click();
      await button(page, "Remove 12 pages").click();
      await page.getByText("The number changed while you were looking. Check it and choose again.").waitFor();
      await button(page, "Remove 15 pages").click();
      await page.getByText("Removed 10 pages. The next sync removes the other 5 pages.", { exact: false }).waitFor();
      assert.deepEqual(automation.posts.map((p) => p.path), [`${PATH}/${path}`, `${PATH}/${path}`]);
      const sent = automation.posts[1]!.body;
      assert.deepEqual([sent.pages, sent.count], ["remove", 15]);
      for (const [key, value] of Object.entries(body)) assert.deepEqual(new Set(sent[key] as string[]), new Set(value));
      assert.deepEqual(automation.previews.at(-1)?.ids, [id]);
    });
  }

  await check("Account picker: kept pages stay, nothing stored asks nothing, and a refused save says why and keeps the ticks", "connections", async (page) => {
    start("google", ["calendar"], { stored: { "holidays@group.calendar.example.test": 1 } });
    await open(page, "calendars");
    const holidays = page.getByRole("checkbox", { name: /^Holidays/ });
    await holidays.uncheck();
    await button(page, "Save calendars").click();
    await page.getByText("1 page from it is in Memrain now.", { exact: false }).waitFor();
    automation.state.pickers.refuse = { status: 502, body: { error: "provider_error", message: "Google did not answer." } };
    await button(page, "Keep the pages").click();
    await page.locator(".calendar-picker").getByRole("alert").waitFor();
    assert.equal(await holidays.isChecked(), false);
    await button(page, "Save calendars").click();
    await button(page, "Keep the pages").click();
    await page.getByText("The pages already stored stay.", { exact: false }).waitFor();
    assert.deepEqual(automation.posts.at(-1)?.body, { calendars: [], pages: "keep" });
    await open(page, "calendars");
    await page.getByRole("checkbox", { name: /^Team/ }).check();
    await button(page, "Save calendars").click();
    await page.getByText("Saved: 2 calendars sync", { exact: false }).waitFor();
    assert.deepEqual(automation.posts.at(-1)?.body, { calendars: ["team@group.calendar.example.test"] });
    assert.equal(automation.previews.length, 2, "only what is left out is counted");
  });

  await check("Account picker: pages of a repository GitHub did not list are never removed under another one's name", "connections", async (page) => {
    start("github", ["github"], { stored: { "acme/widgets": 5 }, hidden: 120 }, (s) => { s.repos.repos[0]!.selected = true; });
    await open(page, "repositories");
    await page.getByRole("checkbox", { name: /^acme\/widgets/ }).uncheck();
    await button(page, "Save repositories").click();
    await button(page, "Remove 5 pages").click();
    await page.getByText("this account also read something the list does not show", { exact: false }).waitFor();
    assert.equal(await page.getByRole("button", { name: /^Remove/ }).count(), 0);
    await picture(page, "left-out-unseen");
  });

  await check("Held deletions confirm only what the dialog was opened with", "connections", async (page) => {
    automation.reset(scenario({ accounts: [account({ held: { lost: 12 } })] }));
    await button(page, "Remove 12 items…").click();
    automation.state.connectors.accounts[0]!.held = { lost: 500 };
    // The page reads its list again every minute.
    await page.clock.runFor(61_000);
    await page.getByText("500 items at Google can no longer be opened.", { exact: false }).waitFor();
    await page.getByRole("dialog").getByRole("button", { name: "Remove 12 items" }).click();
    await page.getByText("This changed while you were looking: 500 items now.", { exact: false }).waitFor();
    assert.deepEqual(automation.posts.map((p) => p.body), [{ kind: "lost", count: 12, digest: "lost-12" }]);
  });

  await check("Held deletions: what waits stands on the row, what is only checked under Manage, and only the age limit deletes for good", "connections", async (page) => {
    automation.reset(scenario({ accounts: [
      account({ services: ["drive"], held: { checking: 1200, lost: 5, scope: 3, aged: 4, removed: { count: 7, until: "2026-12-05T08:00:00Z" } } }),
    ] }));
    await page.getByText("3 files are in folders that were left out. They stay in search until you say yes under Manage, Folders to leave out.").waitFor();
    assert.equal(await page.getByText("1,200 items", { exact: false }).count(), 0, "nothing to do is not said on the row");
    await button(page, "Delete 4 pages for good…").click();
    await page.getByRole("dialog").getByText("facts for good and keeps a receipt", { exact: false }).waitFor();
    await picture(page, "held-dialog");
    await page.getByRole("dialog").getByRole("button", { name: "Delete 4 pages for good" }).click();
    await page.getByText("The next sync deletes 4 pages", { exact: false }).waitFor();
    await page.getByRole("button", { name: /^Manage/ }).first().click();
    await page.getByText("1,200 items are gone at Google. Memrain asks Google about each and removes only what was deleted there.").waitFor();
    await page.getByText("7 pages were removed because they were deleted at Google. They can be restored until 5 Dec.").waitFor();
    await button(page, "Remove now…").waitFor();
    await picture(page, "held-manage");
    await page.getByRole("group", { name: /missing items/ }).getByRole("button", { name: "Keep them" }).click();
    await page.getByText("Kept 1,200 items", { exact: false }).waitFor();
    assert.deepEqual(automation.posts.map((p) => [p.path.split("/").pop(), (p.body as { kind: string }).kind]), [["confirm", "aged"], ["reject", "checking"]]);
  });

  await check("Held deletions: pages deleted at the service are brought back in turns, and exactly those shown", "connections", async (page) => {
    automation.reset(scenario({ accounts: [account({ held: { removed: { count: 7, until: "2026-12-05T08:00:00Z" } } })] }));
    await page.getByRole("button", { name: /^Manage/ }).first().click();
    const sent = () => automation.posts.map((p) => [p.path.split("/deletions/")[1], p.body]);
    await button(page, "Bring them back").waitFor();
    automation.state.connectors.accounts[0]!.held = { removed: { count: 9, until: "2026-12-05T08:00:00Z" } };
    await button(page, "Bring them back").click();
    await page.getByRole("alert").getByText("This changed while you were looking: 9 pages can be brought back now.").waitFor();
    await page.getByText("9 pages were removed because they were deleted at Google.", { exact: false }).waitFor();
    assert.deepEqual(sent(), [["restore", { count: 7, digest: "removed-7" }]], "none came back unseen");
    // The second turn waits, so what has come back so far can be read.
    const { promise: free, resolve: go } = Promise.withResolvers<void>();
    await page.route("**/deletions/restore", async (r) => {
      if (r.request().postDataJSON().count === 5) await free;
      await r.continue();
    });
    await button(page, "Bring them back").click();
    const busy = page.getByRole("button", { name: "Bringing back… 4 of 9" });
    await busy.waitFor();
    assert.ok(await busy.isDisabled());
    await picture(page, "held-bringing-back");
    go();
    await page.getByText("Brought back 9 pages of", { exact: false }).waitFor();
    await page.waitForFunction(() => !document.body.textContent?.includes("were deleted at Google"));
    assert.deepEqual(sent().slice(1), [9, 5, 1].map((count) => ["restore", { count, digest: `removed-${count}` }]));
  });

  await check("Account picker: a site whose pages are not known yet offers to keep them and says to sync once first", "connections", async (page) => {
    start("microsoft", ["sharepoint"], { notReady: true });
    await open(page, "SharePoint sites");
    await page.getByRole("checkbox", { name: /^Team/ }).uncheck();
    await button(page, "Save sites").click();
    await page.getByText("sync this account once first", { exact: false }).waitFor();
    assert.equal(await page.getByRole("button", { name: /^Remove/ }).count(), 0);
    await button(page, "Keep the pages").click();
    await page.getByText("Saved: no SharePoint site is read", { exact: false }).waitFor();
  });

  await check("Account picker: a list that does not load says why, tries again, and Cancel gives the focus back", "connections", async (page) => {
    start("microsoft", ["outlook_mail"], { refuse: { status: 502, body: { error: "provider_error", message: "Outlook did not answer." } } });
    await open(page, "mail folders");
    await page.locator(".calendar-picker").getByRole("alert").waitFor();
    await button(page, "Retry").click();
    await page.getByRole("checkbox", { name: /^Inbox/ }).waitFor();
    await button(page, "Cancel").click();
    const opener = button(page, `Choose mail folders for ${OWNER}`);
    assert.equal(await opener.getAttribute("aria-expanded"), "false");
    assert.equal(await opener.evaluate((e) => e === document.activeElement), true);
  });

  await check("Account picker: mail folders open level by level, show a deleted one, and ask about the mail of a folder left out", "connections", async (page) => {
    start("microsoft", ["outlook_mail"], {});
    await open(page, "mail folders");
    const elsewhere = page.getByRole("group", { name: "Read, in other places" });
    await elsewhere.getByRole("checkbox", { name: /Old customers.*deleted in Outlook, 7 conversations stored/ }).waitFor();
    await elsewhere.getByRole("checkbox", { name: /^Atlas/ }).waitFor();
    await button(page, "Folders in Projects").click();
    const borealis = page.getByRole("checkbox", { name: "Borealis" });
    await borealis.check();
    assert.equal(await elsewhere.getByRole("checkbox", { name: /^Atlas/ }).count(), 0, "a folder found in the tree is not listed twice");
    assert.equal(await page.getByRole("checkbox", { name: /^Atlas/ }).isChecked(), true);
    await page.getByRole("checkbox", { name: /^Archive/ }).check();
    await page.getByText("6 of at most 30 folders ticked.").waitFor();
    await picture(page, "mail-folders");
    await page.getByRole("checkbox", { name: /^Inbox/ }).uncheck();
    await button(page, "Save mail folders").click();
    await page.getByText("Inbox: 340 conversations, 312 of them only here").waitFor();
    await picture(page, "mail-folders-left-out");
    await button(page, "Remove the mail").click();
    await page.getByText("The next sync removes the mail that was only in the folders you left out.", { exact: false }).waitFor();
    const folders = ["sent", "atlas", "gone", "borealis", "archive"];
    assert.deepEqual(automation.posts, [{ path: `${PATH}/mail-folders`, body: { folders } }, { path: `${PATH}/mail-folders`, body: { folders, left_out: "remove" } }]);
  });

  await check("Account picker: more than 30 mail folders cannot be saved, and folders changed elsewhere are read again", "connections", async (page) => {
    start("microsoft", ["outlook_mail"], {}, (s) => {
      s.pickers.mail.folders.push(...Array.from({ length: 40 }, (_, i) => ({ id: `p${i}`, name: `Customer ${i}`, children: 0, kind: null, parent: null })));
      s.pickers.mail.max = 4;
    });
    await open(page, "mail folders");
    await page.getByLabel("Find a folder").fill("Archive");
    await page.getByRole("checkbox", { name: "Archive" }).check();
    await page.getByText("Tick at most 4 mail folders.").waitFor();
    assert.equal(await button(page, "Save mail folders").isDisabled(), true);
    await page.getByRole("checkbox", { name: "Archive" }).uncheck();
    automation.state.pickers.refuse = { status: 409, body: { error: "account_changed" } };
    await button(page, "Save mail folders").click();
    await page.getByText("The folders were changed meanwhile.", { exact: false }).waitFor();
    // Another tab adds a folder: a save here would drop it too, unseen.
    await page.getByRole("checkbox", { name: /^Inbox/ }).uncheck();
    automation.state.pickers.mail.selected.push({ id: "p7", name: "Customer 7", deleted: false, stored: 90, only: 90 });
    await button(page, "Save mail folders").click();
    await page.getByRole("checkbox", { name: /^Customer 7.*90 conversations stored/ }).waitFor();
    assert.equal(await page.getByRole("checkbox", { name: /^Inbox/ }).isChecked(), true);
    assert.equal(await page.locator(".leave-ask").count(), 0);
    assert.equal(automation.state.pickers.mail.selected.length, 5, "nothing was dropped");
  });

  await check("Account picker: 2,000 Teams chats stay searchable, left-out ones come first, and what the list lacks is said", "connections", async (page) => {
    start("microsoft", ["teams_chat"], {}, (s) => {
      s.pickers.chats.chats.push(...Array.from({ length: 2000 }, (_, i) => ({
        id: `19:c${i}`, name: `Customer chat ${i}`, type: "group" as const, last_at: "2026-11-01T10:00:00Z", listed: true, excluded: i === 1999,
      })));
    });
    await open(page, "Teams chats");
    const list = page.getByRole("group", { name: "Teams chats to read" });
    await list.getByRole("checkbox").first().waitFor();
    assert.match((await list.locator("label").first().textContent()) ?? "", /Customer chat 1999/);
    assert.equal(await list.getByRole("checkbox").count(), 50);
    await page.getByText("New chats are read too, unless you leave them out here.").waitFor();
    await page.getByText("The list is incomplete: Microsoft has more chats than the 2,003 shown.", { exact: false }).waitFor();
    await page.getByRole("group", { name: "Left out, not in the current list" }).getByRole("checkbox", { name: /^Old project/ }).check();
    await picture(page, "teams-chats");
    await page.getByLabel("Find a chat").fill("chat 1234");
    await list.getByRole("checkbox", { name: /^Customer chat 1234/ }).uncheck();
    await page.keyboard.press("Tab");
    await button(page, "Save chats").click();
    await page.getByText("Saved: 2 Teams chats are left out", { exact: false }).waitFor();
    assert.deepEqual(new Set(automation.posts[0]!.body.exclude as string[]), new Set(["19:c1999", "19:c1234"]));
    assert.deepEqual(automation.posts[0]!.body.untick, ["19:old"]);
  });

  for (const [kind, scope, provider, services, first, inside, out] of [
    ["drive-folders", "drive-scope", "google", ["drive"], null, "Contracts", ["g2", "g3"]],
    ["ms-folders", "ms-scope", "microsoft", ["onedrive", "sharepoint"], "Documents, OneDrive", "Travel", ["od/1", "od/3"]],
  ] as const) {
    await check(`Account picker: ${kind} are left out in two steps, and files go only for the number shown`, "connections", async (page) => {
      start(provider, [...services], {});
      await open(page, "folders to leave out");
      const [top, below] = kind === "ms-folders" ? ["Payroll", "2026"] : ["Photos", "Signed"];
      if (first !== null) {
        await page.getByRole("group", { name: "Open a drive to leave out its folders" }).waitFor();
        assert.equal(await page.getByRole("checkbox").count(), 0, "a drive is opened, not left out");
        await picture(page, `${kind}-drives`);
        await button(page, `Open ${first}`).click();
      }
      await page.getByRole("checkbox", { name: top }).check();
      await button(page, `Open ${inside}`).click();
      await page.getByRole("checkbox", { name: below }).waitFor();
      assert.equal(await page.getByRole("group", { name: `Folders in ${inside}`, exact: true }).evaluate((e) => e === document.activeElement), true, "the opened folder has the focus");
      await page.getByRole("checkbox", { name: below }).check();
      await page.getByRole("group", { name: "Left out, in other places" }).getByRole("checkbox", { name: top }).waitFor();
      await picture(page, kind);
      await button(page, "Save folders").click();
      await page.getByText("Saved: 2 folders are left out", { exact: false }).waitFor();
      assert.deepEqual(automation.posts, [{ path: `${PATH}/${kind}`, body: { folders: out } }]);

      await open(page, "folders to leave out");
      await page.getByText("The next sync checks which files the folder change removes.", { exact: false }).waitFor();
      await picture(page, `${kind}-waiting`);
      await button(page, "Cancel").click();
      const st = automation.state.pickers;
      Object.assign(st.scope, { ready: true, held: 8, digest: "d8" });
      st.grow = 2;
      await open(page, "folders to leave out");
      await page.getByText("8 files are in folders you left out.", { exact: false }).waitFor();
      await picture(page, `${kind}-confirm`);
      if (first !== null) await button(page, `Open ${first}`).click();
      await page.getByRole("checkbox", { name: top }).uncheck();
      await button(page, "Remove 8 files").click();
      await page.getByText("The number changed while you were looking. Check it and confirm again.").waitFor();
      await button(page, "Remove 10 files").click();
      await page.getByText("Confirmed: 10 files from left-out folders go at the next sync", { exact: false }).waitFor();
      assert.equal(await page.getByRole("checkbox", { name: top }).isChecked(), false, "a choice not saved yet survives the yes");
      await button(page, "Cancel").click();
      assert.deepEqual(automation.posts.slice(1).map((p) => [p.path, p.body]), [
        [`${PATH}/${scope}/confirm`, { revision: 2, count: 8, digest: "d8" }], [`${PATH}/${scope}/confirm`, { revision: 2, count: 10, digest: "d10" }],
      ]);
      await open(page, "folders to leave out");
      automation.state.pickers.refuse = { status: 502, body: { error: "provider_error", message: "The provider did not answer." } };
      await button(page, first === null ? `Open ${inside}` : `Open ${first}`).click();
      await page.locator(".calendar-picker").getByRole("alert").waitFor();
      await button(page, "Retry").click();
      await page.getByRole("checkbox").first().waitFor();
    });
  }

  await check("Manage groups an account by what it reads, what it costs and leaving, one picker at a time", "connections", async (page) => {
    automation.reset(scenario({ accounts: [account({ provider: "microsoft", services: ["outlook_mail", "onedrive", "sharepoint"], mail_tiers: "record", held: { lost: 4 } })] }));
    const panel = page.locator(".account-panel");
    await manage(page, OWNER);
    assert.deepEqual((await panel.getByRole("heading").allTextContents()).map((t) => t.trim().split(/\s{2}|(?<=Leaving)/)[0]), ["What it reads", "What it costs", "Leaving"]);
    await picture(page, "manage");
    for (const what of ["mail folders", "SharePoint sites", "folders to leave out"]) await button(page, `Choose ${what} for ${OWNER}`).waitFor();
    // One picker at a time.
    await button(page, `Choose mail folders for ${OWNER}`).click();
    await button(page, `Choose SharePoint sites for ${OWNER}`).click();
    assert.equal(await page.locator(".calendar-picker").count(), 1);
  });
}
