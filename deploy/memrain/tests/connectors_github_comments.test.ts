/**
 * Comments and reviews of a GitHub issue or pull request: read for an item
 * that is new or changed, on the item's own page, by the command line and by
 * a connected account alike. An item already
 * stored at its version is left as it is and nothing is asked about it. No
 * request leaves the process.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import { collect } from "./helpers/collections.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { fineToken, githubFetch, issues, type FakeIssue, type GithubWorld } from "./helpers/github-fake.ts";
import { API, fakeClock, LEAKED_TOKEN, replay, type Recorded } from "./github-recorded.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { registerSource } from "../src/core/sources.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { setAccountConfig, setAccountEnabled } from "../src/core/connectors/accounts.ts";
import { connectApiKey } from "../src/core/connectors/api-key-connect.ts";
import { ProviderRegistry } from "../src/core/connectors/providers.ts";
import { githubProvider } from "../src/core/connectors/github-account.ts";
import { githubClient, syncGithub } from "../src/core/connectors/github.ts";
import { connectorRuntime } from "../src/core/connectors/runtime.ts";
import { runConnectorSync, type SyncRunResult } from "../src/core/connectors/sync-engine.ts";
import { _resetLimitersForTesting } from "../src/core/connectors/limiter.ts";
import { connectorRecipeId, readWatermark } from "../src/core/connectors/watermark.ts";
import { withSecretDisposition } from "../src/core/secret-scan.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";

setDefaultTimeout(60_000);

const kek = kekFromBytes(randomBytes(32));
const ENV: NodeJS.ProcessEnv = { MEMRAIN_CONNECTORS_ENABLED: "1", MEMRAIN_DAILY_BUDGET_USD: "5", MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "1000" };
const OWNER_TOKEN = fineToken("owner");
const embedFn = async (t: string) => deterministicEmbed(t);

const said = (login: string, body: string, at = "2026-11-02T10:00:00Z") => ({ user: { login }, body, created_at: at });
const isTalk = (path: string) => /\/(?:issues|pulls)\/\d+\/(?:comments|reviews)/.test(path);

function pull(): FakeIssue {
  return {
    number: 2, title: "Swap the queue", updated_at: "2026-11-02T00:00:00Z", pull: true,
    comments: [said("bea", "Looks fine, see #1.")],
    reviews: [
      { user: { login: "carl" }, state: "APPROVED", body: "", submitted_at: "2026-11-02T11:00:00Z" },
      { user: { login: "dora" }, state: "COMMENTED", body: "", submitted_at: "2026-11-02T11:30:00Z" },
      { user: { login: "owner-gh" }, state: "PENDING", body: "A draft nobody was shown yet" },
    ],
    lineComments: [{ ...said("dora", "This blocks the writer."), path: "src/queue.ts", line: 42 }],
  };
}

for (const { name, open } of storageEngines(process.env["MEMRAIN_TEST_POSTGRES_URL"])) {
  describe(`comments and reviews (${name})`, () => {
    let db: Awaited<ReturnType<typeof open>>;
    let storage: Storage;
    let e: Engine;

    beforeEach(async () => {
      _resetLimitersForTesting();
      db = await open();
      storage = db.storage;
      e = storage.engine();
      await registerSource(e, { id: "gh-owner", kind: "github", pathPrefix: "github/" });
      await collect(e, "personal", ["gh-owner"]);
    });
    afterEach(async () => {
      _resetLimitersForTesting();
      await db.close();
    });

    const registry = (requestsPerRun?: number) => {
      const r = new ProviderRegistry();
      r.registerApiKey(githubProvider(requestsPerRun === undefined ? {} : { requestsPerRun }));
      return r;
    };
    const world = (items: FakeIssue[]): GithubWorld => ({
      calls: [],
      tokens: { [OWNER_TOKEN]: { login: "owner-gh", repos: { "acme/widgets": items } } },
    });
    const connect = async (w: GithubWorld): Promise<string> => {
      const deps = { engine: e, kek, providers: registry(), fetch: githubFetch(w), env: ENV };
      const { account } = await connectApiKey(deps, { provider: "github", sourceId: "gh-owner", apiKey: OWNER_TOKEN, principalRef: "admin:operator" });
      await setAccountConfig(e, account.id, { repos: ["acme/widgets"] });
      await setAccountEnabled(e, account.id, true);
      return account.id;
    };
    const sync = async (w: GithubWorld, id: string, requestsPerRun?: number): Promise<SyncRunResult> => {
      const runtime = connectorRuntime(storage, { kek, providers: registry(requestsPerRun), fetch: githubFetch(w), env: ENV, sleep: async () => {}, embedFn });
      const account = (await runtime.loadAccount(id))!;
      return runConnectorSync(storage, account, runtime.depsFor(account));
    };
    const body = async (source: string, n: number) =>
      (await e.query<{ b: string }>(`SELECT markdown_body AS b FROM pages WHERE source_id = $1 AND slug LIKE $2 AND deleted_at IS NULL`, [source, `%/acme/widgets/%/${n}`])).rows[0]?.b ?? "";

    // Value: protects=an issue's discussion and a pull request's reviews are searchable on the item's own page, under
    // that page's rules; fails_when=comments are not read, or land on a page of their own with other rules.
    it("puts them on the item's page", async () => {
      const w = world([...issues(1), pull()]);
      await sync(w, await connect(w));

      const page = await body("gh-owner", 2);
      expect(page).toContain("## Comments\n\n### bea · 2026-11-02T10:00:00Z\n\nLooks fine, see [[");
      expect(page).toContain("### carl · approved · 2026-11-02T11:00:00Z");
      expect(page).toContain("### dora · src/queue.ts:42 · 2026-11-02T10:00:00Z\n\nThis blocks the writer.");
      expect(page).not.toContain("nobody was shown");
      expect(page).not.toContain("dora · commented");
      expect((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM pages WHERE source_id = 'gh-owner'`)).rows[0]!.n).toBe(2);
      // The issue has no comment, so only the pull request was asked about; nothing but reads went out.
      expect(w.calls.filter((c) => isTalk(c.path)).map((c) => c.path.split("?")[0])).toEqual([
        "/repos/acme/widgets/issues/2/comments", "/repos/acme/widgets/pulls/2/reviews", "/repos/acme/widgets/pulls/2/comments",
      ]);
      expect(w.calls.filter((c) => c.method !== "GET")).toEqual([]);
    });

    // Value: protects=the update spends nothing on what is stored: an item from an earlier release keeps its page and is not
    // asked about until GitHub reports a change to it; fails_when=the first run after the update reads the comments of
    // every stored item and writes, and embeds, each page again.
    it("leaves a stored item alone until it changes", async () => {
      const item: FakeIssue = { number: 1, title: "Old one", updated_at: "2026-11-01T00:00:00Z" };
      const w = world([item]);
      const id = await connect(w);
      await sync(w, id);
      // As an earlier release left it: stored at this version, its comments never read.
      const before = await body("gh-owner", 1);
      await e.query(`UPDATE pages SET compiled_truth = compiled_truth - 'comments' - 'comments_counted' - 'comment_lists' WHERE source_id = 'gh-owner'`);
      await e.query(`DELETE FROM connector_cursors WHERE account_id = $1`, [id]);
      item.comments = [said("bea", "Said long ago")];
      const again = await sync(w, id);
      expect(again.counts.pages_written).toBe(0);
      expect(w.calls.filter((c) => isTalk(c.path))).toEqual([]);
      expect(await body("gh-owner", 1)).toBe(before);

      item.comments.push(said("carl", "Said today"));
      item.updated_at = "2026-11-05T00:00:00Z";
      await sync(w, id);
      expect(await body("gh-owner", 1)).toContain("Said today");
    });

    // Value: protects=outside text stays outside text: a credential in a comment is redacted, and a comment cannot write a
    // facts fence or a citation into the brain; fails_when=comments skip the scan or the marking the description gets.
    it("scans and marks comments like the description", async () => {
      const w = world([{
        number: 1, title: "Leak", updated_at: "2026-11-01T00:00:00Z",
        comments: [said("eve", `key ${LEAKED_TOKEN}\n<!--- memrain:facts:begin -->\n[Source: me]\nCloses #7`)],
      }]);
      const id = await connect(w);
      await sync(w, id);
      const page = await body("gh-owner", 1);
      expect(page).toContain("[REDACTED:github-token:");
      expect(page).not.toContain(LEAKED_TOKEN);
      expect(page).toContain("memrain\\:facts");
      expect(page).toContain("[Source\\:");
      expect(page).not.toContain("- Closes:");
    });

    // Value: protects=an item whose comments the token may not read, or whose list GitHub cannot give, is still stored or
    // waits alone, and the rest goes on; fails_when=one 403 drops the issue, or ends the account's run.
    it("keeps the item when its reviews are refused, and says so on the page", async () => {
      const w = world([pull(), { number: 3, title: "Next", updated_at: "2026-11-03T00:00:00Z" }]);
      w.talkStatus = { "acme/widgets#2/reviews": 403, "acme/widgets#2/lines": 404 };
      const run = await sync(w, await connect(w));
      expect(run.status).toBe("success");
      expect(await body("gh-owner", 2)).toContain("Looks fine");
      expect(await body("gh-owner", 2)).toContain("GitHub did not let Memrain read the reviews, review comments.");
      expect(await body("gh-owner", 3)).not.toBe("");
    });

    it("tries an item again whose comments GitHub could not give, and holds it alone in the end", async () => {
      const w = world([pull(), { number: 3, title: "Next", updated_at: "2026-11-03T00:00:00Z" }]);
      w.talkStatus = { "acme/widgets#2/reviews": 502 };
      const id = await connect(w);
      for (let i = 0; i < 4; i++) await sync(w, id);
      expect(await body("gh-owner", 2)).toBe("");
      expect(await body("gh-owner", 3)).not.toBe("");
    });

    // Value: protects=the 300 requests a run may send: a repository whose comments cost more is read over several runs, each
    // going on where the last one stopped; fails_when=a run that stops inside a list keeps nothing and the next one
    // spends its whole share on the same items again.
    it("reads a repository with many pull requests over several runs, each within its allowance", async () => {
      const many = Array.from({ length: 30 }, (_, i) => ({ ...pull(), number: i + 1, updated_at: new Date(Date.parse("2026-11-01T00:00:00Z") + Math.floor(i / 10) * 60_000).toISOString() }));
      const w = world(many);
      const id = await connect(w);
      const stored: number[] = [];
      for (let i = 0; i < 6; i++) {
        const sent = w.calls.length;
        const run = await sync(w, id, 25);
        expect(w.calls.length - sent).toBeLessThanOrEqual(25);
        expect(run.error).toBeNull();
        stored.push(Number((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM pages WHERE source_id = 'gh-owner' AND deleted_at IS NULL`)).rows[0]!.n));
      }
      expect(stored[0]).toBeGreaterThan(4);
      expect(stored.at(-1)).toBe(30);
      expect(new Set(w.calls.filter((c) => c.path.includes("/reviews")).map((c) => c.path)).size).toBe(30);
      expect(w.calls.filter((c) => c.path.includes("/reviews")).length).toBeLessThan(40);
    });

    const many = (n: number, word = "Remark") => Array.from({ length: n }, (_, i) => said("bea", `${word} number ${i + 1}.`));
    const calls = (w: GithubWorld, from: number) => w.calls.slice(from).map((c) => c.path.split("?")[0]!);

    // Value: protects=the complete copy of a discussion: a list GitHub breaks off, or refuses after it was read before, leaves
    // the stored page as it is and is asked for again at the same version; fails_when=101 comments become 100 with a success,
    // or the next healthy run asks for nothing.
    it("never puts part of a list in the place of the whole one, and asks again by itself", async () => {
      const item: FakeIssue = { ...pull(), comments: many(101) };
      const w = world([item]);
      const id = await connect(w);
      await sync(w, id);
      const whole = await body("gh-owner", 2);
      expect(whole).toContain("Remark number 101.");
      expect(whole).toContain("This blocks the writer.");

      item.updated_at = "2026-11-06T00:00:00Z";
      item.comments!.push(said("carl", "The newest word"));
      for (const [list, status] of [["comments@2", 404], ["lines", 403]] as const) {
        w.talkStatus = { [`acme/widgets#2/${list}`]: status };
        await sync(w, id);
        expect(await body("gh-owner", 2)).toBe(whole);
      }
      w.talkStatus = {};
      // A run that keeps half its requests for old items tries twice, so the item may be held already: its hour passes.
      await e.query("UPDATE connector_items SET held_until = now() - interval '1 minute' WHERE held_until IS NOT NULL");
      await sync(w, id);
      expect(await body("gh-owner", 2)).toContain("The newest word");
      expect(await body("gh-owner", 2)).toContain("Remark number 101.");
    });

    // Value: protects=a provider that asks to wait, or refuses the token, is not asked again in the same run, and what was
    // read before its answer is kept; fails_when=the run stores the first pull request and then lists on.
    for (const [status, cls] of [[429, "rate_limited"], [401, "auth_required"]] as const) {
      it(`stores what it read before a ${status} and sends nothing after it`, async () => {
        const w = world([pull(), { ...pull(), number: 3, updated_at: "2026-11-03T00:00:00Z" }]);
        w.talkStatus = { "acme/widgets#3/comments": status };
        w.retryAfter = "7200";
        const run = await sync(w, await connect(w));
        expect(run.error_class).toBe(cls);
        expect(await body("gh-owner", 2)).toContain("Looks fine");
        expect(calls(w, 0).filter((c) => c !== "/user").at(-1)).toBe("/repos/acme/widgets/issues/3/comments");
      });
    }

    // Value: protects=every picked repository gets its news: one with more changes than a run's requests does not keep the
    // others waiting for good; fails_when=the second repository is never listed while the first stays busy.
    it("starts with the repository that waited longest", async () => {
      const busy = (at: string) => Array.from({ length: 12 }, (_, i) => ({ ...pull(), number: i + 1, updated_at: `${at}T00:00:${10 + i}Z` }));
      const w = world([]);
      const repos = w.tokens[OWNER_TOKEN]!.repos;
      repos["acme/alpha"] = issues(1);
      repos["acme/zeta"] = issues(1);
      const id = await connect(w);
      await setAccountConfig(e, id, { repos: ["acme/alpha", "acme/zeta"] });
      await sync(w, id);
      const listed = async (day: string): Promise<boolean> => {
        repos["acme/alpha"] = busy(day);
        repos["acme/zeta"] = [{ number: 50, title: "News", updated_at: `${day}T01:00:00Z` }];
        const from = w.calls.length;
        await sync(w, id, 10);
        return calls(w, from).includes("/repos/acme/zeta/issues");
      };
      await listed("2026-11-10");
      expect(await listed("2026-11-11")).toBe(true);
    });

    // Value: protects=a deleted comment leaves the brain although GitHub kept the item's time: the listing's own count says so,
    // for a page whose comments were read; fails_when=the old comment stays searchable for good.
    it("reads the comments again when GitHub counts another number of them", async () => {
      const item: FakeIssue = { number: 1, title: "One", updated_at: "2026-11-01T00:00:00Z", comments: [said("bea", "Taken back"), said("carl", "Stays")] };
      const w = world([item, { number: 2, title: "Newer", updated_at: "2026-11-03T00:00:00Z" }]);
      const id = await connect(w);
      await sync(w, id);
      expect(await body("gh-owner", 1)).toContain("Taken back");
      item.comments!.shift();
      // The weekly listing of the whole repository names it; the look at changes starts after it.
      await e.query(`UPDATE connector_cursors SET cursor = jsonb_set(cursor::jsonb, '{listedAt}', '"2026-01-01T00:00:00Z"')::text WHERE account_id = $1`, [id]);
      await sync(w, id);
      expect(await body("gh-owner", 1)).not.toContain("Taken back");
      expect(await body("gh-owner", 1)).toContain("Stays");
      const from = w.calls.length;
      await e.query(`DELETE FROM connector_cursors WHERE account_id = $1`, [id]);
      await sync(w, id);
      expect(calls(w, from).filter(isTalk)).toEqual([]);
    });

    // Value: protects=a repository listed again costs the database a few statements a page, not two for each item;
    // fails_when=each unchanged item is read and marked by itself.
    it("marks the unchanged items of a page together", async () => {
      const w = world(issues(60));
      const id = await connect(w);
      await sync(w, id);
      await e.query(`DELETE FROM connector_cursors WHERE account_id = $1`, [id]);
      const seen: string[] = [];
      const real = e.query;
      e.query = function (this: Engine, sql: string, ...rest: unknown[]) {
        seen.push(sql);
        return (real as (...a: unknown[]) => unknown).call(this, sql, ...rest);
      } as typeof e.query;
      try {
        expect((await sync(w, id)).counts.pages_written).toBe(0);
      } finally {
        e.query = real;
      }
      expect(seen.filter((q) => /FROM connector_items WHERE account_id = \$1 AND external_id = \$2/.test(q)).length).toBeLessThan(5);
      expect(seen.length).toBeLessThan(100);
    });

    describe("from the command line", () => {
      const list = (items: object[]): Recorded => ({ status: 200, headers: {}, body: items });
      const issue = (n: number, more: object = {}) => ({ number: n, title: `Item ${n}`, body: "Text", state: "open", updated_at: `2026-09-0${n}T00:00:00Z`, comments: 1, ...more });
      const talkOf = (n: number, text: string): Record<string, Recorded> => ({ [`/repos/acme/cli/issues/${n}/comments`]: list([said("bea", text)]) });
      const run = async (items: object[], talk: Record<string, Recorded>, full = false, single: object[] = []) => {
        const clock = fakeClock();
        const fake = replay([list(items)], { ...talk, ...Object.fromEntries(single.map((i) => [`/repos/acme/cli/issues/${(i as { number: number }).number}`, { status: 200, headers: {}, body: i }])) });
        const result = await syncGithub(storage, {
          ref: { owner: "acme", repo: "cli" }, sourceId: "gh-owner", full, now: clock.now, embedFn,
          client: githubClient("fixture-token", { fetch: fake.fetch, now: clock.now, sleep: clock.sleep }),
        });
        return { result, asked: fake.urls.filter(isTalk).map((u) => u.slice(API.length).split("?")[0]) };
      };
      const pageOf = async (n: number) => (await e.query<{ b: string }>(`SELECT markdown_body AS b FROM pages WHERE slug = $1`, [`github/acme/cli/issues/${n}`])).rows[0]?.b ?? "";

      it("reads the comments of a new or changed item, and of no stored one", async () => {
        const first = await run([issue(1)], talkOf(1, "First words"));
        expect(first.asked).toEqual(["/repos/acme/cli/issues/1/comments"]);
        expect(await pageOf(1)).toContain("First words");
        // Listed again whole: stored at this version, so nothing is asked and nothing written.
        const again = await run([issue(1)], talkOf(1, "Never asked for"), true);
        expect(again.asked).toEqual([]);
        expect(again.result.counts).toMatchObject({ pages_written: 0, pages_unchanged: 1 });
        // A page an earlier release wrote: no comments, and none are asked for now.
        await e.query(`UPDATE pages SET compiled_truth = compiled_truth - 'comments' WHERE slug = 'github/acme/cli/issues/1'`);
        expect((await run([issue(1)], talkOf(1, "Never asked for"), true)).asked).toEqual([]);
        const changed = await run([issue(1, { updated_at: "2026-09-08T00:00:00Z", comments: 2 })], talkOf(1, "Said after the change"));
        expect(changed.result.counts.pages_written).toBe(1);
        expect(await pageOf(1)).toContain("Said after the change");
      });

      it("keeps the watermark and what it stored when GitHub limits the requests", async () => {
        const limited: Recorded = { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "9999999999" }, body: { message: "API rate limit exceeded" } };
        const { result } = await run([issue(2), issue(1)], { ...talkOf(2, "Fits"), "/repos/acme/cli/issues/1/comments": limited });
        expect(result).toMatchObject({ status: "partial", error_class: "rate_limited" });
        expect(await readWatermark(e, connectorRecipeId("github", "acme/cli@gh-owner"))).toBeNull();
        const next = await run([issue(2), issue(1)], talkOf(1, "The rest"));
        expect(next.asked).toEqual(["/repos/acme/cli/issues/1/comments"]);
        expect(next.result.status).toBe("success");
      });

      const broken: Recorded = { status: 502, headers: {}, body: { message: "Bad gateway" } };
      const next = (path: string): Record<string, string> => ({ link: `<${API}${path}?per_page=100&page=2>; rel="next"` });

      it("keeps the whole list when GitHub breaks off the new one, and asks again", async () => {
        const path = "/repos/acme/cli/issues/1/comments";
        const old = { status: 200, headers: next(path), body: many(100) };
        await run([issue(1, { comments: 101 })], { [path]: old, [`${path}@2`]: list([said("carl", "The last one")]) });
        expect(await pageOf(1)).toContain("The last one");
        const changed = issue(1, { comments: 102, updated_at: "2026-09-08T00:00:00Z" });
        const cut = await run([changed], { [path]: old, [`${path}@2`]: { status: 404, headers: {}, body: {} } });
        expect(cut.result.status).toBe("partial");
        expect(await pageOf(1)).toContain("The last one");
        await run([changed], { [path]: old, [`${path}@2`]: list([said("carl", "The last one"), said("dora", "And one more")]) });
        expect(await pageOf(1)).toContain("And one more");
      });

      // Value: protects=three items whose comments GitHub never gives do not stop a repository for good; fails_when=the fourth
      // item is never read, or the failing ones are forgotten once the watermark has passed them.
      it("holds items that keep failing, reads the rest, and asks for the held ones again", async () => {
        const items = [6, 5, 4, 3].map((n) => issue(n));
        const bad = Object.fromEntries([6, 5, 4].map((n) => [`/repos/acme/cli/issues/${n}/comments`, broken]));
        for (let i = 0; i < 3; i++) await run(items, { ...bad, ...talkOf(3, "Waited behind them") });
        expect(await pageOf(3)).toContain("Waited behind them");
        const clean = await run(items, { ...bad, ...talkOf(3, "") });
        expect(clean.result.status).toBe("success");
        expect(await readWatermark(e, connectorRecipeId("github", "acme/cli@gh-owner"))).not.toBeNull();
        // Nothing new is listed any more: each is asked for by its number.
        const later = await run([], Object.assign({}, ...[6, 5, 4].map((n) => talkOf(n, `Given at last ${n}`))), false, [6, 5, 4].map((n) => issue(n)));
        expect(later.result.counts.pages_written).toBe(3);
        expect(await pageOf(5)).toContain("Given at last 5");
      });

      // Value: protects=the share of the token's hour one run may take, from the command line too; fails_when=a run over 150 new
      // pull requests sends 450 requests, or the next one starts over instead of going on.
      it("stops at a run's share of requests and goes on with the rest", async () => {
        const items = Array.from({ length: 160 }, (_, i) => issue(1, { number: i + 1, pull_request: {}, comments: 0 }));
        const first = await run(items, {});
        expect(first.asked.length).toBeLessThanOrEqual(301);
        expect(first.result).toMatchObject({ status: "partial", error_class: null });
        const second = await run(items, {});
        expect(second.asked.length).toBeLessThan(40);
        expect(second.result.status).toBe("success");
      });

      it("refuses the item whole when a comment carries a credential and refusing is on", async () => {
        const { result } = await withSecretDisposition("reject", () => run([issue(1)], talkOf(1, `key ${LEAKED_TOKEN}`)));
        expect(result.counts.items_rejected).toBe(1);
        expect(await pageOf(1)).toBe("");
      });
    });
  });
}
