/**
 * A page that another page explicitly replaces (superseded.ts): in a real
 * search over PGLite, when both are results, the replacement stands above it and
 * is named on it. Only a `supersedes` link written with the link tool counts,
 * only while it is valid and only when the caller may see both pages. A page the
 * query names, a page found by a relationship and a search bounded in time keep
 * their order.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { deletePage, putPage } from "../src/core/pages.ts";
import { indexPageIntoSearch } from "../src/core/page-index.ts";
import { addLink, removeLink } from "../src/core/links.ts";
import { hybridSearch, type SearchHit, type SearchOptions } from "../src/core/search/hybrid.ts";
import { applySuperseded } from "../src/core/search/superseded.ts";
import { estTokens } from "../src/core/search/token-budget.ts";
import { parseSearchExclusions } from "../src/core/search/query-operators.ts";
import { deterministicEmbedQuery } from "./det-embed.ts";
import { failingEmbed } from "./rank-flags-fixture.ts";

setDefaultTimeout(60_000);

const OLD = "notes/pricing-2024";
const NEW = "notes/pricing-2025";
const LATEST = "notes/pricing-2026";
const QUERY = "workshop pricing daily rate";
const OLD_TITLE = "Prices of the first year";

let tmp: string;
let storage: Storage;
let cache: string | undefined;

async function page(slug: string, title: string, body: string, extra: { frontmatter?: Record<string, unknown>; compiled_truth?: Record<string, unknown> } = {}): Promise<void> {
  await putPage(storage, { slug, title, markdown_body: body, ...extra });
  await indexPageIntoSearch(storage, { slug, title, markdown_body: body }, { embedFn: deterministicEmbedQuery });
}
const supersedes = (source_slug: string, target_slug: string, extra: { valid_from?: string; valid_until?: string } = {}) =>
  addLink(storage, { source_slug, target_slug, type: "supersedes", ...extra });

const search = (opts: SearchOptions = {}, query = QUERY): Promise<SearchHit[]> =>
  hybridSearch(storage, query, {
    k: 5, embedQuery: deterministicEmbedQuery, intent: "topic", noExpansion: true, noCache: true, noTelemetry: true,
    onMeta: (m) => { cache = m.cache; }, ...opts,
  });
const slugs = (hits: SearchHit[]) => hits.map((h) => h.sourcePath.replace(/^page:\/\//, ""));
const nameOn = (hits: SearchHit[], slug: string) => hits.find((h) => h.sourcePath === `page://${slug}`)?.superseded_by;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-superseded-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  // The old page matches the query best, so it leads until a link says otherwise.
  await page(OLD, OLD_TITLE, "Workshop pricing daily rate. The workshop pricing daily rate is 900.");
  await page("notes/venue", "Venue", "The workshop room has a daily rate too.");
  await page(NEW, "Rates", "Our workshop has a new daily rate of 1100, see the pricing sheet, travel and catering are extra.");
});
afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("superseded pages in search", () => {
  // Value: protects=the page in force is read before the one it replaced; fails_when=the link is ignored.
  it("puts the replacement above the page it replaces and names it there", async () => {
    const before = slugs(await search());
    expect(before[0]).toBe(OLD);
    expect(before).toContain(NEW);
    await supersedes(NEW, OLD);
    const hits = await search();
    expect(slugs(hits).slice(0, 2)).toEqual([NEW, OLD]);
    expect(nameOn(hits, OLD)).toBe(NEW);
    expect(nameOn(hits, NEW)).toBeUndefined();
    expect(slugs(hits).sort()).toEqual([...before].sort());
    for (let i = 1; i < hits.length; i++) expect(hits[i - 1]!.score).toBeGreaterThanOrEqual(hits[i]!.score);
  });

  it("only names a replacement the search did not find", async () => {
    const found = (await search()).filter((h) => h.sourcePath !== `page://${NEW}`);
    await supersedes(NEW, OLD);
    const hits = await applySuperseded(found, {
      engine: storage.engine(), visible: async () => true, named: async () => new Set(), pinned: new Set(),
    });
    expect(slugs(hits)).toEqual(slugs(found));
    expect(nameOn(hits, OLD)).toBe(NEW);
  });

  // Value: protects=the set of results a caller asked for; fails_when=a page below the cutoff is lifted over it.
  it("leaves a replacement below the cutoff there and names it", async () => {
    await supersedes(NEW, OLD);
    const hits = await search({ k: 1 });
    expect(slugs(hits)).toEqual([OLD]);
    expect(nameOn(hits, OLD)).toBe(NEW);
  });

  it("moves only the two pages the link connects", async () => {
    await page("notes/agenda", "Agenda", "Workshop pricing and the daily rate are on the agenda.");
    const before = slugs(await search());
    await supersedes(NEW, OLD);
    const swap: Record<string, string> = { [OLD]: NEW, [NEW]: OLD };
    expect(before.indexOf(OLD)).toBeLessThan(before.indexOf(NEW) - 1);
    expect(slugs(await search())).toEqual(before.map((s) => swap[s] ?? s));
  });

  // Value: protects=asking for a page by its name returns that page; fails_when=its replacement takes the first place.
  it("never moves a page the query names by title, slug or alias", async () => {
    await page("notes/old-terms", "Terms of trade", "Payment terms: thirty days, workshop terms.", { compiled_truth: { aliases: ["trade sheet"] } });
    await page("notes/new-terms", "Conditions", "Payment in fourteen days, workshop terms and trade.");
    const asked = ["Terms of trade", "old terms", "trade sheet"].flatMap((query) => [1, 5].map((k) => ({ query, k })));
    const before = await Promise.all(asked.map(({ query, k }) => search({ k }, query).then(slugs)));
    await supersedes("notes/new-terms", "notes/old-terms");
    for (const [i, { query, k }] of asked.entries()) {
      const hits = await search({ k }, query);
      expect(before[i]![0]).toBe("notes/old-terms");
      expect(slugs(hits)).toEqual(before[i]!);
      expect(nameOn(hits, "notes/old-terms")).toBe("notes/new-terms");
    }
    expect(slugs(await search({}, "payment terms thirty workshop"))[0]).toBe("notes/new-terms");
  });

  // Value: protects=the answer a relationship names; fails_when=a link between two people pages reorders it.
  it("never moves a page the relationship arm found", async () => {
    await page("companies/acme", "Acme", "Acme makes anvils.");
    await page("people/ada", "Ada", "Likes tea.");
    await page("people/bea", "Bea", "Acme was founded, who founded Acme is told here.");
    await addLink(storage, { source_slug: "people/ada", target_slug: "companies/acme", type: "founded" });
    await supersedes("people/bea", "people/ada");
    const ask = (relationalArm: boolean) => search({ relationalArm }, "who founded Acme");
    const hits = slugs(await ask(true));
    expect(hits.indexOf("people/ada")).toBeGreaterThanOrEqual(0);
    expect(hits.indexOf("people/ada")).toBeLessThan(hits.indexOf("people/bea"));
  });

  it("follows a chain to its last page", async () => {
    await page(LATEST, "Rates again", "The workshop daily rate and pricing were raised once more, to 1300, with new terms.");
    await supersedes(NEW, OLD);
    await supersedes(LATEST, NEW);
    const hits = await search();
    expect(nameOn(hits, OLD)).toBe(LATEST);
    expect(nameOn(hits, NEW)).toBe(LATEST);
    const order = slugs(hits);
    expect(order.indexOf(LATEST)).toBeLessThan(order.indexOf(OLD));
    expect(order.indexOf(LATEST)).toBeLessThan(order.indexOf(NEW));
  });

  it("leaves pages that replace each other alone", async () => {
    const before = slugs(await search());
    await supersedes(NEW, OLD);
    await supersedes(OLD, NEW);
    const hits = await search();
    expect(slugs(hits)).toEqual(before);
    expect(nameOn(hits, OLD)).toBeUndefined();
  });

  it("ignores a link that is over, another link type, a link found in text and a deleted replacement", async () => {
    const before = slugs(await search());
    await supersedes(NEW, OLD, { valid_from: "2020-01-01", valid_until: "2021-01-01" });
    await addLink(storage, { source_slug: NEW, target_slug: OLD, type: "related_to" });
    await page(LATEST, "Later", "Bicycles.", { frontmatter: { supersedes: OLD } });
    await storage.engine().query(
      `INSERT INTO links (source_slug, target_slug, type, link_source, source_id) VALUES ($1, $2, 'supersedes', 'markdown', 'default')
       ON CONFLICT DO NOTHING`, ["notes/venue", OLD]);
    expect(slugs(await search())).toEqual([...before, LATEST]);
    expect(nameOn(await search(), OLD)).toBeUndefined();

    await supersedes(LATEST, OLD);
    expect(nameOn(await search(), OLD)).toBe(LATEST);
    await deletePage(storage, LATEST);
    expect(nameOn(await search(), OLD)).toBeUndefined();
  });

  // Value: protects=a page the caller may not read is not even named; fails_when=the fence is skipped.
  it("never names a diary replacement to a remote caller", async () => {
    await page("life/diary/2026-01-02", "Day", "Workshop pricing daily rate thoughts.");
    await supersedes("life/diary/2026-01-02", OLD);
    expect(nameOn(await search({ remote: true }), OLD)).toBeUndefined();
    expect(nameOn(await search(), OLD)).toBe("life/diary/2026-01-02");
  });

  // Value: protects=a hidden page leaves no trace in the order; fails_when=only the replacement is checked.
  it("does not let a page the caller may not see lift its replacement", async () => {
    const found = await search();
    await supersedes(NEW, OLD);
    const hits = await applySuperseded(found, {
      engine: storage.engine(), visible: async (slug) => slug !== OLD, named: async () => new Set(), pinned: new Set(),
    });
    expect(hits).toEqual(found);
  });

  it("does nothing in a search bounded in time", async () => {
    const day = 86_400_000;
    const at = (offset: number) => new Date(Date.now() + offset).toISOString();
    const bounds: SearchOptions[] = [{ until: at(day) }, { since: at(-day) }, { since: at(-day), until: at(day) }];
    const before = await Promise.all(bounds.map((b) => search(b).then(slugs)));
    await supersedes(NEW, OLD);
    for (const [i, b] of bounds.entries()) {
      const hits = await search(b);
      expect(slugs(hits)).toEqual(before[i]!);
      expect(hits.every((h) => h.superseded_by === undefined)).toBe(true);
    }
  });

  // Value: protects=rows the fill appends follow the same rule; fails_when=the stage runs before the fill.
  it("orders a page the any-word fill appended", async () => {
    const query = `${QUERY} 900`;
    const ask = async () => slugs(await search({ embedQuery: failingEmbed }, query));
    const before = await ask();
    expect(before[0]).toBe(OLD);
    expect(before).toContain(NEW);
    await supersedes(NEW, OLD);
    const after = await ask();
    expect(after.indexOf(NEW)).toBeLessThan(after.indexOf(OLD));
  });

  // Value: protects=a search that had results keeps them; fails_when=a long replacement takes its short
  // predecessor's place before the budget is applied, and the whole-rows rule then returns nothing.
  it("trades places only among the rows a token budget or a tight return leaves", async () => {
    const cost = (h: SearchHit) => estTokens(h.content) + estTokens(h.title ?? "");
    const first = (await search())[0]!;
    await page(NEW, "Rates", `Our workshop has a new daily rate of 1100, see the pricing sheet. ${"Travel and catering are extra. ".repeat(6)}`);
    const asked: SearchOptions[] = [
      { tokenBudget: cost(first) },
      { adaptiveReturn: { enabled: true, otherMax: 1 } },
      { tokenBudget: cost(first), exclude: parseSearchExclusions("x -zebra", "search") },
    ];
    for (const opts of asked) expect(slugs(await search(opts))).toEqual([OLD]);
    await supersedes(NEW, OLD);
    for (const opts of asked) {
      for (const want of ["bypass", "hit"]) {
        let hits = await search({ ...opts, noCache: want === "bypass" });
        for (let i = 0; want === "hit" && cache !== "hit" && i < 40; i++) {
          await Bun.sleep(25);
          hits = await search({ ...opts, noCache: false });
        }
        if (want === "hit") expect(cache).toBe("hit");
        expect(slugs(hits)).toEqual([OLD]);
        expect(nameOn(hits, OLD)).toBe(NEW);
      }
    }
    // Room for both: the replacement leads again.
    const all = (await search()).reduce((n, h) => n + cost(h), 0);
    expect(slugs(await search({ tokenBudget: all })).slice(0, 2)).toEqual([NEW, OLD]);
  });

  // Value: protects=an excluding search (`exclude`, as `memrain search` passes it) orders the rows it returns;
  // fails_when=excluded rows spend the budget of the count, or a row below k takes a place inside it.
  it("orders what is left after the exclusions", async () => {
    await page("notes/zebra", "Workshop pricing daily rate", `Workshop pricing daily rate, zebra. ${"The workshop pricing daily rate by room. ".repeat(12)}`);
    const exclude = parseSearchExclusions("x -zebra", "search");
    expect(slugs(await search())[0]).toBe("notes/zebra");
    const left = await search({ exclude });
    const budget = left.reduce((n, h) => n + estTokens(h.content) + estTokens(h.title ?? ""), 0);
    const before = slugs(left);
    expect(before).toEqual([OLD, NEW, "notes/venue"]);
    await supersedes(NEW, OLD);
    expect(slugs(await search({ exclude, tokenBudget: budget }))).toEqual([NEW, OLD, "notes/venue"]);
    const cut = await search({ exclude, k: 1 });
    expect(slugs(cut)).toEqual([OLD]);
    expect(nameOn(cut, OLD)).toBe(NEW);
  });

  // Value: protects=the order follows the link, not the cache; fails_when=the cache stores the order the link made.
  it("shows a new or removed link in a repeated, cached search at once", async () => {
    const cached = { noCache: false };
    const settle = async (): Promise<SearchHit[]> => {
      for (let i = 0; i < 40; i++) {
        const hits = await search(cached);
        if (cache === "hit") return hits;
        await Bun.sleep(25);
      }
      throw new Error("the search was never cached");
    };
    expect(slugs(await settle())[0]).toBe(OLD);
    await supersedes(NEW, OLD);
    expect(slugs(await search(cached)).slice(0, 2)).toEqual([NEW, OLD]);
    const again = await settle();
    expect(slugs(again).slice(0, 2)).toEqual([NEW, OLD]);
    expect(nameOn(again, OLD)).toBe(NEW);
    // No write announces the last day of a link: the cached ranking is still served, without its effect.
    await storage.engine().query(`UPDATE links SET valid_until = CURRENT_DATE - 1 WHERE type = 'supersedes'`);
    const over = await search(cached);
    expect(cache).toBe("hit");
    expect(slugs(over)[0]).toBe(OLD);
    expect(nameOn(over, OLD)).toBeUndefined();
    await storage.engine().query(`UPDATE links SET valid_until = NULL WHERE type = 'supersedes'`);
    expect(slugs(await search(cached))[0]).toBe(NEW);
    await removeLink(storage, { source_slug: NEW, target_slug: OLD, type: "supersedes" });
    expect(slugs(await search(cached))[0]).toBe(OLD);
  });
});
