// A page too long for one answer, read in the panel: it opens with its start, says how much is shown, and reads on.
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { DEEP_QUOTE, LONG_SLUG, longPage } from "./long-page.ts";
import { pageBlocks, visibleText } from "../src/lib/markdown.ts";

type Check = (name: string, view: string, body: (page: Page) => Promise<void>, opts?: { before?: () => void }) => Promise<void>;

const PAGE = `page/${encodeURIComponent(LONG_SLUG)}`;
const marked = (page: Page) => page.waitForFunction(() => {
  const h = CSS.highlights.get("cite-quote");
  return h && h.size === 1 ? [...h][0]!.toString() : null;
}, undefined, { timeout: 20_000 }).then((h) => h.jsonValue());

export async function longPageChecks(check: Check, shots: string): Promise<void> {
  const before = () => { longPage.reset(); };
  const shot = async (page: Page, name: string, on?: Locator) => {
    for (const [width, height] of [[1280, 900], [820, 1100], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${name}: no sideways scroll at ${width}`);
      await on?.evaluate((el) => el.scrollIntoView({ block: "center" }));
      if (shots !== "") await page.screenshot({ path: join(shots, `long-${name}-${width}.png`) });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
  };

  await check("Long page: it opens with its start, says how much is shown, reads on a part at a time and then whole", `app#${PAGE}`, async (page) => {
    await page.getByText("This is a long page (2 MB). The first 6% is shown.").waitFor();
    assert.equal(longPage.asked.length, 1, "one request opens the page");
    assert.ok(longPage.sent[0]! < 200_000, `the first answer is one part, got ${longPage.sent[0]}`);
    await shot(page, "start");
    const more = page.getByRole("button", { name: "Show more", exact: true });
    await shot(page, "end-of-part", more);
    await more.evaluate((el) => el.scrollIntoView({ block: "center" }));
    const top = await page.evaluate(() => window.scrollY);
    await more.click();
    await page.getByText("The first 12% is shown.", { exact: false }).waitFor();
    assert.ok(Math.abs(await page.evaluate(() => window.scrollY) - top) < 400, "the reader keeps their place");
    // Every table and fence that crossed a border is whole: no bars or back-ticks are left in the prose.
    assert.equal(await page.locator(".md > p").filter({ hasText: /^\||```|---/ }).count(), 0);
    await page.getByRole("button", { name: "Show all", exact: true }).click();
    await page.getByText("All of it is shown.", { exact: false }).waitFor({ timeout: 20_000 });
    assert.equal(await page.getByText("The last words of the day.").count(), 1);
    assert.equal(await page.locator(".md > p").filter({ hasText: /^\||```|---/ }).count(), 0);
    assert.equal(await page.getByRole("button", { name: /^Show (more|all)$/ }).count(), 0);
    await page.getByRole("button", { name: "As written", exact: true }).click();
    assert.equal(await page.locator("pre.raw").evaluate((el) => el.textContent), longPage.body, "every character is there");
  }, { before });

  await check("Long page: a link to a passage deep in the page opens at that passage", `app#${PAGE}?q=${encodeURIComponent(DEEP_QUOTE)}`, async (page) => {
    assert.equal(await marked(page), DEEP_QUOTE);
    const passage = page.locator(".md > p").filter({ hasText: DEEP_QUOTE });
    const box = await passage.boundingBox();
    assert.ok(box && box.y > 0 && box.y < 900, `the passage is on the screen, got ${JSON.stringify(box)}`);
    assert.ok(longPage.asked.length < 16, "it stops at the passage");
    await shot(page, "passage", passage);
    const place = await page.evaluate(() => window.scrollY);
    const parts = await page.locator(".md > h3").count();
    await page.getByRole("button", { name: "Show more", exact: true }).evaluate((b: HTMLButtonElement) => b.click());
    await page.waitForFunction((n) => document.querySelectorAll(".md > h3").length > n, parts);
    assert.ok(Math.abs(await page.evaluate(() => window.scrollY) - place) < 5, "reading on does not jump back to the passage");
  }, { before });

  await check("Long page: a search result opens the page at the words that were found", `app#search/${encodeURIComponent("cora harbour")}`, async (page) => {
    await page.getByRole("link", { name: "A long day of talks", exact: true }).click();
    assert.equal(await marked(page), `${DEEP_QUOTE}, and Cora signs it`);
    const box = await page.locator(".md > p").filter({ hasText: DEEP_QUOTE }).boundingBox();
    assert.ok(box && box.y > 0 && box.y < 900, `the passage is on the screen, got ${JSON.stringify(box)}`);
  }, { before });

  await check("Long page: a search result found by its title opens at the top and misses nothing", `app#search/${encodeURIComponent("day of talks")}`, async (page) => {
    await page.getByRole("link", { name: "A long day of talks", exact: true }).click();
    await page.getByText("The first 6% is shown.", { exact: false }).waitFor();
    assert.equal(await page.getByText("was not found", { exact: false }).count(), 0);
    assert.equal(longPage.asked.length, 1, "nothing is searched for");
  }, { before });

  await check("Long page: a page changed meanwhile is never joined to its older start, and reloads", `app#${PAGE}`, async (page) => {
    await page.getByText("The first 6% is shown.", { exact: false }).waitFor();
    longPage.body = `The new first line.\n\n${longPage.body}`;
    await page.getByRole("button", { name: "Show all", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "This page was changed while you were reading it." }).waitFor();
    assert.equal(await page.getByText("The new first line.").count(), 0);
    assert.equal(await page.getByRole("button", { name: /^Show (more|all)$/ }).count(), 0, "only a reload goes on");
    const reload = page.getByRole("button", { name: "Reload the page", exact: true });
    assert.equal(await reload.count(), 2, "at the top, where Show all was pressed, and at the end");
    await shot(page, "changed", reload.first());
    await shot(page, "changed-end", reload.last());
    await reload.first().click();
    await page.getByText("The new first line.").waitFor();
  }, { before });
  await check("Long page: a part that does not come keeps what was read, and trying again goes on from there", `app#${PAGE}`, async (page) => {
    await page.getByText("The first 6% is shown.", { exact: false }).waitFor();
    longPage.after = 4;
    await page.getByRole("button", { name: "Show all", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "The rest could not be loaded." }).waitFor();
    await page.getByText("The first 24% is shown.", { exact: false }).waitFor();
    longPage.after = Infinity;
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await page.getByText("All of it is shown.", { exact: false }).waitFor({ timeout: 20_000 });
    assert.equal(await page.getByRole("alert").count(), 0);
  }, { before });

  await check("Long page: Try again goes on with the search for the passage that it interrupted", `app#${PAGE}?q=${encodeURIComponent(DEEP_QUOTE)}`, async (page) => {
    await page.getByRole("alert").filter({ hasText: "The rest could not be loaded." }).waitFor();
    assert.equal(await page.getByText("was not found", { exact: false }).count(), 0, "a search that stopped has not found nothing");
    longPage.after = Infinity;
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    assert.equal(await marked(page), DEEP_QUOTE);
    assert.equal(await page.getByRole("alert").count(), 0);
  }, { before: () => { before(); longPage.after = 3; } });

  await check("Long page: a page the reader may no longer read gives no further part, and what was read stays", `app#${PAGE}`, async (page) => {
    await page.getByText("The first 6% is shown.", { exact: false }).waitFor();
    longPage.after = 1;
    longPage.refusal = { error: "not_found", message: "page not found" };
    await page.getByRole("button", { name: "Show more", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "The rest could not be loaded." }).waitFor();
    assert.ok(await page.locator(".md > h3").count() > 5, "the read part is still there");
  }, { before });

  // Value: protects=the page opens at the passage whatever the text around it is; fails_when=the search reads the
  // stored Markdown while the highlight reads the page, or the paragraph is brought into view instead of the passage;
  // why_new=the test page had none of these; seam=none
  const fill = "Nothing of note was said here.\n\n".repeat(9_000);
  for (const [name, body, quote, seen] of [
    ["a link inside it", `${fill}The [lease](#pages) starts tomorrow.\n\n${fill}`, "The lease starts tomorrow", "The lease starts tomorrow"],
    ["the same words in the hidden top of the page", `---\nname: Lease starts\n---\n${fill}The ![plan](x.png) says the lease starts.\n\n${fill}`, "lease starts", "lease starts"],
    ["a wide gap across the end of a part", `${"word ".repeat(25_700)}\n\nThe lease${" ".repeat(3_000)}starts tomorrow.\n\n${fill}`, "The lease starts tomorrow", `The lease${" ".repeat(3_000)}starts tomorrow`],
    ["a paragraph of many screens before it", `${"word ".repeat(25_000)}The lease starts tomorrow. ${"word ".repeat(40_000)}`, "The lease starts tomorrow", "The lease starts tomorrow"],
    ["a wide line of code around it", `${fill}\`\`\`\n${"code ".repeat(300)}The lease starts tomorrow. ${"code ".repeat(300)}\n\`\`\`\n\n${fill}`, "The lease starts tomorrow", "The lease starts tomorrow"],
  ] as const) {
    await check(`Long page: it opens at a passage with ${name}`, `app#${PAGE}?q=${encodeURIComponent(quote)}`, async (page) => {
      assert.equal(await marked(page), seen);
      assert.equal(await page.getByText("was not found", { exact: false }).count(), 0);
      const box = await page.evaluate(() => {
        const r = ([...CSS.highlights.get("cite-quote")!][0] as Range).getClientRects()[0]!;
        return { x: r.x, y: r.y, w: innerWidth, h: innerHeight };
      });
      assert.ok(box.y > 0 && box.y < box.h && box.x > 0 && box.x < box.w, `the passage is on the screen, got ${JSON.stringify(box)}`);
      if (shots !== "") await page.screenshot({ path: join(shots, `long-passage-${name.replaceAll(" ", "-")}.png`) });
    }, { before: () => { before(); longPage.reset(body); } });
  }

  // Value: protects=the search for a passage reads exactly what the page shows; fails_when=Markdown.tsx shows a block or
  // a link otherwise than visibleText says, so the highlight lands beside the words; why_new=two walks over one tree; seam=none
  const every = `---\nname: Hidden\n---\n# A long day of talks\n\n## Plan **for** _March_\n\nA [lease](https://example.test/a "t"), a [page](#pages), a [[notes/plan|named]] and a [[notes/other]] link, \`code\` and ![](x.png) and ![map](m.png).\nSecond line \\*as typed\\*.\n\n- one\n- **two**\n  goes on\n\n1. first\n2. second\n\n> quoted\n> > twice\n>\n> - in a quote\n\n| Task | Who |\n| --- | --- |\n| Lease | [[people/cora|Cora]] |\n| Short |\n\n\`\`\`ts\nconst a = 1;\n\n  b();\n\`\`\`\n\n---\n\n<b>not markup</b> 👩‍👩‍👧 end`;
  await check("Long page: the text that is searched is the text the page shows, to the character", `app#${PAGE}`, async (page) => {
    await page.getByText("not markup", { exact: false }).waitFor();
    assert.equal(await page.locator(".md").evaluate((el) => el.textContent), visibleText(pageBlocks(every, "A long day of talks", Infinity).blocks).texts.join(""));
  }, { before: () => { before(); longPage.reset(every); } });

  await check("Long page: reading on by keyboard keeps the focus on Show more, and then goes to the new text", `app#${PAGE}`, async (page) => {
    const more = page.getByRole("button", { name: "Show more", exact: true });
    const focus = () => page.evaluate(() => `${document.activeElement?.tagName}: ${document.activeElement?.textContent?.slice(0, 40)}`);
    await more.focus();
    await page.keyboard.press("Enter");
    await page.getByText("The first 67% is shown.", { exact: false }).waitFor();
    assert.equal(await focus(), "BUTTON: Show more");
    const before = await page.locator(".md > *").count();
    const last = () => page.locator(".md > *").nth(before - 1).evaluate((el) => el.getBoundingClientRect().bottom);
    const place = await last();
    await page.keyboard.press("Enter");
    await page.getByText("All of it is shown.", { exact: false }).waitFor();
    const first = await page.locator(".md > *").nth(before).evaluate((el) => `${el.tagName}: ${el.textContent!.slice(0, 40)}`);
    assert.equal(await focus(), first);
    assert.ok(Math.abs(await last() - place) < 40, `the reader keeps their place: ${place} became ${await last()}`);
    if (shots !== "") await page.screenshot({ path: join(shots, "long-focus-new-text.png") });
  }, { before: () => { before(); longPage.reset(Array.from({ length: 13_000 }, (_, i) => `Note number ${i} of the long day.`).join("\n\n").slice(0, 390_000)); } });

  // Value: protects=a keyboard reader goes on where the new text begins; fails_when=the last part only makes a block
  // longer and the focus goes to the block's start, screens above; why_new=the check above adds new blocks; seam=none
  const grown = (start: string, end: string) => [`${start}${"word ".repeat(52_400)}`, `${"tail ".repeat(3_000)}${end}`] as const;
  for (const [name, [first, rest]] of [
    ["a paragraph", grown("[Old link](https://example.test/old) ", "[New link](https://example.test/new) end.")],
    ["a table", [`| Task | Link |\n| --- | --- |\n| Lease | [Old link](https://example.test/old) |\n${"| Step | done |\n".repeat(17_460)}`, `${"| Later | done |\n".repeat(500)}| End | [New link](https://example.test/new) |\n`]],
  ] as const) {
    await check(`Long page: reading on by keyboard inside ${name} that only grew goes to its new text`, `app#${PAGE}`, async (page) => {
      const more = page.getByRole("button", { name: "Show more", exact: true });
      await more.focus();
      await page.keyboard.press("Enter");
      await page.getByText(/The first 9\d% is shown\./).waitFor();
      await more.evaluate((el) => el.scrollIntoView({ block: "center" }));
      const chars = await page.locator(".md").evaluate((el) => el.textContent!.length);
      await page.keyboard.press("Enter");
      await page.getByText("All of it is shown.", { exact: false }).waitFor();
      const at = await page.evaluate(() => {
        const md = document.querySelector(".md")!;
        const before = document.createRange();
        before.setStart(md, 0);
        before.setEndBefore(document.activeElement!);
        return { chars: md.contains(document.activeElement) ? before.toString().length : -1, y: document.activeElement!.getBoundingClientRect().top, h: innerHeight };
      });
      assert.ok(Math.abs(at.chars - chars) < 5, `the focus is where the new text begins: ${JSON.stringify(at)}, not ${chars}`);
      assert.ok(at.y > 0 && at.y < at.h, `and that is on the screen: ${JSON.stringify(at)}`);
      await page.keyboard.press("Tab");
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), "New link");
    }, { before: () => { before(); longPage.reset(`${first}${rest}`); } });
  }

  // Value: protects=the hidden block on top of a page; fails_when=a part that ends inside it shows and marks it.
  const top = `---\nname: Lease starts\ndescription: |\n${"  line of metadata\n".repeat(7_300)}---\n`;
  await check("Long page: a hidden block on top that is longer than a part is neither shown nor searched", `app#${PAGE}`, async (page) => {
    await page.getByText("The text of this page starts further on.", { exact: false }).waitFor();
    assert.equal(await page.getByText("line of metadata", { exact: false }).count(), 0);
    if (shots !== "") for (const [width, height] of [[1280, 900], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      await page.screenshot({ path: join(shots, `long-hidden-top-${width}.png`) });
    }
    await page.evaluate((hash) => { location.hash = hash; }, `${PAGE}?q=${encodeURIComponent("lease starts")}`);
    assert.equal(await marked(page), "lease starts");
    assert.equal(await page.locator(".md").evaluate((el) => el.textContent!.slice(0, 11)), "The lease s");
  }, { before: () => { before(); longPage.reset(`${top}The lease starts tomorrow.\n\n${fill}`); } });

  await check("Long page: Show all by keyboard leaves the focus at the top, where it was pressed", `app#${PAGE}`, async (page) => {
    await page.getByRole("button", { name: "Show all", exact: true }).focus();
    await page.keyboard.press("Enter");
    await page.getByText("All of it is shown.", { exact: false }).waitFor({ timeout: 20_000 });
    assert.ok(await page.evaluate(() => document.activeElement?.classList.contains("notice")));
  }, { before });

  await check("Long page: a passage that is nowhere says so instead of showing the page as if it were found", `app#${PAGE}?q=${encodeURIComponent("Nobody said this")}`, async (page) => {
    await page.getByText("The quoted passage was not found.", { exact: false }).waitFor({ timeout: 20_000 });
  }, { before });

  await check("Long page: two megabytes without a line break open and show whole", `app#${PAGE}`, async (page) => {
    await page.getByRole("button", { name: "Show all", exact: true }).click();
    await page.getByText("All of it is shown.", { exact: false }).waitFor({ timeout: 20_000 });
    assert.equal(await page.locator(".md > p").evaluateAll((all) => all.map((p) => p.textContent!.length).join()), String(longPage.body.length));
  }, { before: () => { before(); longPage.reset(`${"Καλημέρα 👩‍👩‍👧 word ".repeat(50_000)}end`); } });
}
