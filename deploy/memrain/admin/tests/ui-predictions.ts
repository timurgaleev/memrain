// The Predictions page: answers in place, the pile without dates as one line, dates only after a look, and the price before a paid check.
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Page } from "playwright";
import type { FoundDates, JudgePlan, Prediction, PredictionState, PredictionSummary } from "../src/lib/predictions.ts";

type Check = (name: string, view: string, body: (page: Page) => Promise<void>) => Promise<void>;
interface State { lists: Partial<Record<PredictionState, Prediction[]>>; summary?: Partial<PredictionSummary>; dates?: FoundDates; plan?: JudgePlan }

const prediction = (id: number, claim: string, over: Partial<Prediction> = {}): Prediction => ({
  id, revision: `r${id}`, claim, holder: "people/cora-lind", weight: 0.7, since: "2026-06-01", until: null, quality: null, resolved_at: null, by: null, check: null,
  page: null, title: "Harbour office move", source_url: null, ...over,
});
const NAMELESS = Array.from({ length: 120 }, (_, i) => prediction(i + 100, `The market will change, part ${i + 1}`, { holder: null }));

/** Like http/predictions.ts: 50 a page. Returns what the page posted. */
async function serve(page: Page, st: State): Promise<Array<{ path: string; body: Record<string, unknown> }>> {
  const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
  const at = (s: PredictionState) => st.lists[s] ?? [];
  await page.route((u) => u.pathname.startsWith("/admin/api/predictions"), async (r) => {
    const url = new URL(r.request().url());
    const path = url.pathname.slice("/admin/api/predictions".length);
    if (path === "/summary") {
      return r.fulfill({ json: {
        counts: { answer: at("answer").length, open: at("open").length, resolved: at("resolved").length, undated: at("undated").length },
        record: { all: { known: 0, right: 0, wrong: 0, partly: 0, accuracy: null, few: true, by_person: 0 }, domains: [], holders: [], sources: [] },
        statements: [], statements_at: null, statements_source: null, outdated: null, paid: true, judge_again: null, ...st.summary,
      } satisfies PredictionSummary });
    }
    if (r.request().method() === "POST") {
      const body = r.request().postDataJSON() as Record<string, unknown>;
      posts.push({ path, body });
      if (path === "/resolve") return r.fulfill({ json: { state: "resolved", quality: body["quality"], revision: `${body["revision"]}+` } });
      if (path === "/dates") return r.fulfill({ json: body["plan"] === st.dates!.plan ? { ...st.dates, saved: st.dates!.found } : st.dates });
      if (body["max_usd"] === undefined) return r.fulfill({ json: st.plan });
      st.summary = { ...st.summary, judge_again: { started_at: "2026-11-09T12:00:00Z", finished_at: null, looked_at: 0, judged: 0, errors: 0, stopped: false } };
      return r.fulfill({ json: { started: true } });
    }
    const from = Number(url.searchParams.get("cursor") ?? 0);
    const found = at(url.searchParams.get("state") as PredictionState);
    return r.fulfill({ json: { items: found.slice(from, from + 50), next_cursor: from + 50 < found.length ? String(from + 50) : null } });
  });
  await page.reload();
  return posts;
}

export async function predictionsChecks(check: Check, shots: string): Promise<void> {
  const shoot = async (page: Page, name: string) => {
    for (const width of [375, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${name}: no sideways scroll at ${width}`);
      if (shots !== "") await page.screenshot({ path: join(shots, `${name}-${width}.png`) });
    }
  };

  await check("Predictions: what can be answered comes first, an answer is saved in place, and a pile without dates is one line until it is asked for", "app#predictions", async (page) => {
    const posts = await serve(page, {
      lists: { answer: [
        prediction(1, "The harbour office opens by autumn", { until: "2026-10-31", page: "notes/harbour" }),
        prediction(2, "A second shop opens in the old town", { check: { verdict: "incorrect", confidence: 0.9, at: "2026-11-01T02:00:00Z" } }),
      ], undated: NAMELESS },
      dates: { found: 2, examples: [{ claim: "The market will change by June 2027", until: "2027-06-30" }], plan: "two" },
    });
    const rows = page.locator(".line-list > li");
    await rows.first().waitFor();
    assert.equal(await rows.count(), 2);
    await rows.nth(1).getByText("Memrain checked: did not come true. Is that right?", { exact: true }).waitFor();
    await page.getByText("120 predictions name no date, so there is nothing to answer yet.", { exact: false }).waitFor();
    assert.equal(await page.getByRole("navigation", { name: "Main" }).locator('[aria-current="page"]').textContent(), "Predictions");
    await shoot(page, "org-predictions");
    await rows.first().getByRole("button", { name: /^Came true/ }).click();
    await rows.first().getByText("Came true.", { exact: true }).waitFor();
    await page.getByRole("link", { name: "Show them", exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll(".line-list > li").length === 50);
    await page.getByRole("button", { name: "Find dates", exact: true }).click();
    await page.getByText("2 predictions name a date. For example:", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Save the dates", exact: true }).click();
    await page.getByRole("button", { name: "Find dates", exact: true }).waitFor();
    assert.deepEqual(posts, [
      { path: "/resolve", body: { id: 1, revision: "r1", quality: "correct" } }, { path: "/dates", body: {} }, { path: "/dates", body: { plan: "two" } },
    ]);
  });
  await check("Predictions, Results: checking again names its price, and starts only after the yes", "app#predictions/results", async (page) => {
    const posts = await serve(page, { lists: {}, plan: { takes: 25, about_usd: 0.02, max_usd: 0.1014 } });
    await page.getByText("No answers yet. Each prediction you answer shows up here.", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Check again", exact: true }).click();
    await page.getByText("This checks 25 predictions and costs about $0.02, at most $0.11.", { exact: true }).waitFor();
    assert.deepEqual(posts.map((p) => p.body), [{}]);
    await shoot(page, "org-predictions-price");
    await page.getByRole("button", { name: "Start", exact: true }).click();
    await page.getByText("Running since", { exact: false }).waitFor();
    assert.deepEqual(posts.at(-1)!.body, { max_usd: 0.1014 });
    // The address of the page this one replaced.
    await page.evaluate(() => { window.location.hash = "calibration"; });
    await page.getByRole("heading", { level: 1, name: "Predictions", exact: false }).waitFor();
    await page.getByText("Say how each one turned out.", { exact: false }).or(page.getByText("Nothing to answer now.", { exact: false })).first().waitFor();
  });
}
