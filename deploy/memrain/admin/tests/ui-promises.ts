// The Promises page: its parts and filters, the answers in place with Undo, and where the keyboard goes.
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Page } from "playwright";
import type { PromiseItem, PromiseResult, PromiseSection } from "../src/lib/promises.ts";

type Check = (name: string, view: string, body: (page: Page) => Promise<void>, opts?: { before?: () => void }) => Promise<void>;

const promise = (id: number, what: string, over: Partial<PromiseItem> = {}): PromiseItem => ({
  id, name: "Cora Lind", what, since: "2026-11-03", due: null, late: false, kind: "mail", page: `mail/${id}`, source_url: "https://mail.google.com/mail/?authuser=erin%40example.com#all/18c2f0a1", ...over,
});
const PROMISES: Partial<Record<PromiseSection, PromiseItem[]>> = {
  owe: [
    promise(1, "Send the signed lease", { due: "2026-11-06", late: true }),
    promise(2, "Book the room for the offsite in the harbour office, with a projector and lunch for twelve people", { due: "2026-11-12", name: "Harbour office team", kind: "meeting", source_url: null }),
    ...Array.from({ length: 118 }, (_, i) => promise(i + 3, `Answer question ${i + 1}`, { kind: i % 2 ? "chat" : "note", page: i % 2 ? `chat/${i}` : null, source_url: null, name: i % 3 ? "Dana Fox" : null })),
  ],
  owed: [promise(201, "Send you the floor plan", { due: "2026-11-20" })],
  waiting: [promise(301, "Asked for the delivery date")],
};

type Act = { id: number; action: "done" | "not_needed" | "later" | "reopen"; days?: number; answer?: string | null };
interface State { promises: typeof PROMISES; answered: Map<number, PromiseResult>; reads: string[]; posts: Act[]; failing: boolean }

/** Like http/promises.ts: 50 a page, narrowed by the server, and an Undo takes back only the answer it was offered for. */
async function serve(page: Page, promises: typeof PROMISES): Promise<State> {
  const st: State = { promises, answered: new Map(), reads: [], posts: [], failing: false };
  await page.route((u) => u.pathname === "/admin/api/loops/promises/act", async (r) => {
    const body = r.request().postDataJSON() as Act;
    st.posts.push(body);
    const was = st.answered.get(body.id);
    if (was !== undefined && was.state !== "open" && (body.action !== "reopen" || body.answer !== was.answer)) return r.fulfill({ json: { ...was, result: "already" } });
    const now: PromiseResult = { result: "changed", state: body.action === "reopen" ? "open" : body.action, back_on: body.action === "later" ? "2026-11-16" : null, answer: `${body.id} ${body.action}` };
    st.answered.set(body.id, now);
    return r.fulfill({ json: now });
  });
  await page.route((u) => u.pathname === "/admin/api/loops/promises", async (r) => {
    if (st.failing) return r.fulfill({ status: 500, json: { error: "internal" } });
    const ask = new URL(r.request().url()).searchParams;
    st.reads.push(ask.toString());
    const from = Number(ask.get("cursor") ?? 0);
    const q = (ask.get("q") ?? "").toLowerCase();
    const found = (st.promises[ask.get("section") as PromiseSection] ?? []).filter((p) => (st.answered.get(p.id)?.state ?? "open") === "open"
      && (ask.get("kind") ?? p.kind) === p.kind && (ask.get("when") !== "late" || p.late) && `${p.name} ${p.what}`.toLowerCase().includes(q));
    return r.fulfill({ json: { items: found.slice(from, from + 50), next_cursor: from + 50 < found.length ? String(from + 50) : null } });
  });
  await page.reload();
  return st;
}

export async function promisesChecks(check: Check, shots: string): Promise<void> {
  const shoot = async (page: Page, name: string) => {
    for (const width of [375, 820, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${name}: no sideways scroll at ${width}`);
      if (shots !== "") await page.screenshot({ path: join(shots, `${name}-${width}.png`) });
    }
  };
  const row = (page: Page, n: number) => page.locator(".line-list > li").nth(n);
  const focused = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("aria-label"));

  await check("Promises: each part has an address, the server narrows and pages the list, and a promise opens its page and its original", "app#promises", async (page) => {
    const st = await serve(page, PROMISES);
    const rows = page.locator(".line-list > li");
    const count = (n: number) => page.waitForFunction((want) => document.querySelectorAll(".line-list > li").length === want, n);
    await page.getByRole("heading", { name: /^Your promises/ }).waitFor();
    await count(50);
    assert.equal(await page.getByRole("link", { name: "Promises", exact: true }).first().getAttribute("aria-current"), "page");
    assert.equal(await page.getByRole("link", { name: "Send the signed lease", exact: true }).getAttribute("href"), "#page/mail%2F1");
    assert.equal(await rows.first().getByRole("link", { name: /^Open in Gmail/ }).getAttribute("target"), "_blank");
    await rows.first().getByText("Email, since 3 Nov · late, was due 6 Nov", { exact: false }).waitFor();
    assert.equal(await page.getByRole("link", { name: "Set aside", exact: true }).getAttribute("href"), "#notifications");
    await shoot(page, "promises");
    await page.setViewportSize({ width: 375, height: 900 });
    for (const label of ["Done", "Not needed", "Later"]) {
      assert.ok((await rows.first().getByRole("button", { name: `${label}: Send the signed lease` }).boundingBox())!.height >= 44);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByRole("button", { name: "Show more", exact: true }).click();
    await count(100);
    await page.getByLabel("Source", { exact: true }).selectOption({ label: "Meeting" });
    await count(1);
    await page.getByLabel("Date", { exact: true }).selectOption({ label: "Late" });
    await page.getByText("Nothing matches.", { exact: false }).waitFor();
    await page.getByRole("button", { name: "Show all", exact: true }).click();
    await count(50);
    await page.getByLabel("Find by name or words").fill("harbour");
    await page.clock.runFor(400);
    await count(1);
    assert.deepEqual(st.reads.slice(-4), ["section=owe&kind=meeting", "section=owe&kind=meeting&when=late", "section=owe", "section=owe&q=harbour"]);
    for (const [hash, title, text] of [["#promises/owed", "Promised to you", "Send you the floor plan"], ["#promises/waiting", "Waiting on you", "Asked for the delivery date"], ["#promises/ask", "Still open?", "Nothing to ask about."], ["#promises/nonsense", "Your promises", "Send the signed lease"]] as const) {
      await page.evaluate((h) => { window.location.hash = h; }, hash);
      await page.getByRole("heading", { name: new RegExp(`^${title.replace("?", "\\?")}`) }).waitFor();
      await page.getByText(text, { exact: false }).first().waitFor();
      assert.equal(await page.getByRole("navigation", { name: "Promises" }).locator('[aria-current="page"]').textContent(), title);
    }
  });

  await check("Promises: Done, Not needed and Later answer in place with Undo, and the keyboard stays there", "app#promises/owe", async (page) => {
    const st = await serve(page, PROMISES);
    await row(page, 0).getByRole("button", { name: "Done: Send the signed lease" }).click();
    await row(page, 0).getByText("Marked done.", { exact: true }).waitFor();
    assert.equal(await focused(page), "Undo: Send the signed lease");
    await row(page, 0).getByRole("button", { name: /^Undo/ }).click();
    await row(page, 0).getByRole("button", { name: "Done: Send the signed lease" }).waitFor();
    assert.equal(await focused(page), "Done: Send the signed lease");
    await row(page, 0).getByRole("button", { name: /^Later/ }).click();
    assert.equal(await focused(page), "1 week: Send the signed lease");
    await page.keyboard.press("Escape");
    await row(page, 0).getByRole("button", { name: /^Later/ }).click();
    await shoot(page, "promises-later");
    await row(page, 0).getByRole("button", { name: /^1 week/ }).click();
    await row(page, 0).getByText("Back on 16 Nov.", { exact: true }).waitFor();
    await row(page, 2).getByRole("button", { name: /^Not needed/ }).click();
    await row(page, 2).getByText("Marked not needed.", { exact: true }).waitFor();
    assert.deepEqual(st.posts, [{ id: 1, action: "done" }, { id: 1, action: "reopen", answer: "1 done" }, { id: 1, action: "later", days: 7 }, { id: 3, action: "not_needed" }]);
    // Done in another window since: this Undo is of the Later, so it changes nothing and the row says how it stands.
    st.answered.set(1, { result: "changed", state: "done", back_on: null, answer: "elsewhere" });
    await row(page, 0).getByRole("button", { name: /^Undo/ }).click();
    await row(page, 0).getByText("Marked done.", { exact: true }).waitFor();
    assert.equal(st.answered.get(1)!.state, "done");
    // Answered in another window, closed by a reply, and no longer there.
    st.answered.set(2, { result: "changed", state: "done", back_on: null, answer: "elsewhere" });
    await row(page, 1).getByRole("button", { name: /^Not needed/ }).click();
    await row(page, 1).getByText("Marked done.", { exact: true }).waitFor();
    st.answered.set(4, { result: "changed", state: "closed", back_on: null, answer: null });
    await row(page, 3).getByRole("button", { name: /^Done/ }).click();
    await row(page, 3).getByText("This was closed already.", { exact: true }).waitFor();
    assert.equal(await row(page, 3).getByRole("button").count(), 0);
    await page.route((u) => u.pathname === "/admin/api/loops/promises/act", (r) => r.fulfill({ status: 404, json: { error: "not_found" } }), { times: 1 });
    await row(page, 4).getByRole("button", { name: /^Done/ }).click();
    await row(page, 4).getByRole("alert").waitFor();
    await row(page, 4).getByRole("button", { name: /^Done/ }).waitFor();
    await shoot(page, "promises-answered");
    await page.reload();
    await row(page, 0).getByText("Answer question 3").waitFor();
  });

  await check("Promises: a slow answer leaves the keyboard where its person went meanwhile", "app#promises/owe", async (page) => {
    await serve(page, PROMISES);
    /** Every answer waits for the returned call. */
    const slow = async () => {
      let release = () => {};
      const held = new Promise<void>((done) => { release = done; });
      await page.route((u) => u.pathname === "/admin/api/loops/promises/act", async (r) => { await held; await r.fallback(); }, { times: 1 });
      return () => release();
    };
    let answer = await slow();
    await row(page, 0).getByRole("button", { name: /^Done/ }).focus();
    await page.keyboard.press("Enter");
    await page.locator('.promise-actions[aria-busy="true"]').waitFor();
    await row(page, 1).getByRole("button", { name: /^Not needed/ }).focus();
    const there = await focused(page);
    answer();
    await row(page, 0).getByText("Marked done.", { exact: true }).waitFor();
    assert.equal(await focused(page), there);
    // Nobody went anywhere: the keyboard goes on with Undo.
    answer = await slow();
    await page.keyboard.press("Enter");
    await page.locator('.promise-actions[aria-busy="true"]').waitFor();
    answer();
    await row(page, 1).getByText("Marked not needed.", { exact: true }).waitFor();
    assert.match(String(await focused(page)), /^Undo: /);
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.querySelectorAll(".line-list > li")[2]?.contains(document.activeElement)), true, "Tab goes on to the next promise");
  });

  await check("Promises: nothing there says where they come from, and a failed read is not an empty list", "app#promises", async (page) => {
    const st = await serve(page, {});
    await page.getByText("You have no open promises.", { exact: false }).waitFor();
    assert.equal(await page.getByLabel("Source", { exact: true }).count(), 0);
    await shoot(page, "promises-empty");
    st.failing = true;
    await page.reload();
    await page.locator(".tile-error").waitFor();
    assert.equal(await page.getByText("You have no open promises.", { exact: false }).count(), 0);
    await shoot(page, "promises-failed");
    st.failing = false;
    st.promises = PROMISES;
    await page.getByRole("button", { name: "Retry" }).click();
    await page.getByText("Send the signed lease").waitFor();
  });
}
