// "Kinds of pages" under Features, against a small copy of its routes (http/admin-kinds.ts) that keeps its state.
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Page } from "playwright";
import type { KindChange, KindPlan, KindsReport, PageKind } from "../src/lib/page-kinds.ts";
import { PASSKEY } from "./ui-states.ts";

type Check = (name: string, view: string, body: (page: Page) => Promise<void>, opts?: { before?: () => void }) => Promise<void>;

const kind = (name: string, one: string, many: string, pages: number, over: Partial<PageKind> = {}): PageKind =>
  ({ name, one, many, pages, nature: "page", expert: false, folders: [], aliases: [], built_in: true, ...over });
const report = (): KindsReport => ({
  kinds: [kind("person", "Person", "People", 210, { nature: "person" }), kind("meeting", "Meeting", "Meetings", 1480), kind("note", "Note", "Notes", 3900), kind("diary", "Diary page", "Diary pages", 12),
    kind("case-study", "Case study", "Case studies", 8, { built_in: false, folders: ["case-studies"], aliases: ["success-story"] })],
  not_a_kind: [{ type: "peson", pages: 3 }, { type: null, pages: 1 }],
  could_be_kinds: [
    { from: "folder", kind: { name: "contract", one: "Contract", many: "Contracts", nature: "page", expert: false, folders: ["contracts"] }, pages: 120 },
    { from: "ready", kind: { name: "customer", one: "Customer", many: "Customers", nature: "company", expert: true, folders: ["customers"] }, pages: 0 },
  ],
});

async function serve(page: Page, st: KindsReport): Promise<Array<{ path: string; body: { changes: KindChange[]; plan_hash?: string } }>> {
  const posts: Array<{ path: string; body: { changes: KindChange[]; plan_hash?: string } }> = [];
  let fresh = false;
  await page.addInitScript(PASSKEY);
  await page.route("**/admin/api/passkey/reauth/*", (r) => {
    if (r.request().url().endsWith("/verify")) fresh = true;
    return r.fulfill({ json: { ok: true, optionsJSON: { challenge: "AQID", allowCredentials: [], userVerification: "required" } } });
  });
  await page.route((u) => u.pathname.startsWith("/admin/api/kinds"), (r) => {
    if (r.request().method() === "GET") return r.fulfill({ json: st });
    const path = new URL(r.request().url()).pathname.slice("/admin/api/kinds".length);
    const body = JSON.parse(r.request().postData() ?? "{}") as { changes: KindChange[]; plan_hash?: string };
    const c = body.changes[0]!;
    if (path === "" && !fresh) return r.fulfill({ status: 403, json: { error: "reauth_required" } });
    posts.push({ path, body });
    if (c.one === "Diary") return r.fulfill({ status: 400, json: { error: "invalid_params", message: "“diary” keeps pages private and cannot be used for another kind." } });
    const was = st.kinds.find((k) => k.name === c.name);
    const next: PageKind = { ...(was ?? kind(c.name ?? c.one!.toLowerCase(), "", "", 0, { built_in: false })), one: c.one ?? was?.one ?? "", many: c.many ?? was?.many ?? `${c.one}s`, folders: c.folders ?? was?.folders ?? [] };
    const plan: KindPlan = {
      changes: [{ op: c.op, kind: next, ...(c.op === "remove" ? { pages_left: 8 } : {}) }],
      moves: [
        ...(c.move_pages ? [{ name: next.name, from: "folders" as const, pages: 120, now: 120, examples: [{ slug: "contracts/frame", title: "Frame agreement with Nordwerk" }, { slug: "contracts/lease", title: null }] }] : []),
        ...(c.move_words ? [{ name: next.name, from: "words" as const, pages: 2, now: 2, examples: [{ slug: "old/harbour", title: "Harbour move" }] }] : []),
      ],
      plan_hash: "h1",
    };
    if (path === "") {
      st.kinds = [...st.kinds.filter((k) => k.name !== next.name), ...(c.op === "remove" ? [] : [{ ...next, pages: c.move_pages ? 120 : next.pages }])];
      st.could_be_kinds = st.could_be_kinds.filter((o) => o.kind.name !== next.name);
    }
    return r.fulfill({ json: plan });
  });
  await page.reload();
  return posts;
}

export async function pageKindsChecks(check: Check, shots: string, before: () => void): Promise<void> {
  const both = async (page: Page, name: string) => {
    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${name}: no sideways scroll at ${width}`);
      if (shots !== "") await page.screenshot({ path: join(shots, `${name}-${width}.png`), fullPage: true });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
  };
  const opts = { before };
  const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

  await check("Kinds of pages: a found folder is shown first, then changed with the passkey, and the list follows", "app#features/page-kinds", async (page) => {
    const posts = await serve(page, report());
    await page.getByText("We found 120 notes in contracts. Make them a kind of their own?").waitFor();
    assert.equal(await page.getByText(/\b(type|ontology|schema|slug)\b/i).count(), 0, "no word of our trade");
    await both(page, "page-kinds");
    await button(page, "Look at Contracts").click();
    const dialog = page.getByRole("dialog");
    assert.equal(await dialog.getByLabel("One is called").inputValue(), "Contract");
    assert.equal(await dialog.getByLabel("Folders", { exact: true }).inputValue(), "contracts");
    await both(page, "page-kinds-add");
    await dialog.getByRole("button", { name: "See what changes" }).click();
    await dialog.getByText("120 pages change their kind. The text stays as it is.").waitFor();
    await dialog.getByText("AI no longer looks for new facts in them. Facts already saved stay.").waitFor();
    await dialog.getByText("For example “Frame agreement with Nordwerk” and “contracts/lease”.").waitFor();
    await both(page, "page-kinds-preview");
    await dialog.getByRole("button", { name: "Save" }).click();
    await page.getByText("“Contracts” is saved.").waitFor();
    await page.getByRole("list", { name: "Kinds of pages" }).getByText("Contracts 120").waitFor();
    assert.deepEqual(posts.map((p) => [p.path, p.body.plan_hash]), [["/preview", undefined], ["", "h1"]]);
    assert.deepEqual(posts[1]!.body.changes, [{ op: "add", one: "Contract", many: "Contracts", name: "contract", nature: "page", folders: ["contracts"], move_pages: true }]);
  }, opts);

  await check("Kinds of pages: one that comes with Memrain only gets a name, private ones get no button, and a refusal is said in the dialog", "app#features/page-kinds", async (page) => {
    const posts = await serve(page, report());
    const list = page.getByRole("list", { name: "Kinds of pages" });
    await list.getByText("Diary pages 12").waitFor();
    assert.equal(await page.getByRole("button", { name: /Diary/ }).count(), 0);
    await button(page, "Rename People").click();
    const dialog = page.getByRole("dialog");
    assert.equal(await dialog.getByLabel("Folders", { exact: true }).count(), 0);
    await dialog.getByLabel("Several are called").fill("Contacts");
    await dialog.getByRole("button", { name: "See what changes" }).click();
    await dialog.getByRole("button", { name: "Save" }).click();
    await list.getByText("Contacts 210").waitFor();
    assert.deepEqual(posts.at(-1)!.body.changes, [{ op: "change", one: "Person", many: "Contacts", name: "person" }]);

    await button(page, "Add a kind").click();
    await dialog.getByLabel("One is called").fill("Diary");
    await dialog.getByRole("button", { name: "See what changes" }).click();
    await dialog.getByRole("alert").getByText("keeps pages private", { exact: false }).waitFor();
    await dialog.getByRole("button", { name: "Cancel" }).click();

    await button(page, "Change Case studies").click();
    await dialog.getByLabel("Also the pages saved as success-story").check();
    await dialog.getByRole("button", { name: "See what changes" }).click();
    await dialog.getByText("2 pages with one of its other words change their kind. The text stays as it is.").waitFor();
    await dialog.getByText("For example “Harbour move”.").waitFor();
    await both(page, "page-kinds-words");
    assert.deepEqual([posts.at(-1)!.body.changes[0]!.move_pages, posts.at(-1)!.body.changes[0]!.move_words], [false, true]);
    await dialog.getByRole("button", { name: "Back" }).click();
    await dialog.getByRole("button", { name: "Cancel" }).click();

    await button(page, "Remove Case studies").click();
    await dialog.getByRole("button", { name: "See what changes" }).click();
    await dialog.getByText("8 pages keep the word “case-study” and stay where they are.").waitFor();
    await dialog.getByRole("button", { name: "Remove" }).click();
    await page.getByText("“Case studies” is removed.").waitFor();
    await button(page, "Make peson a kind").waitFor();
  }, opts);
}
