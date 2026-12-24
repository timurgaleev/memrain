import { afterAll, beforeAll, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { putPage } from "../src/core/pages.ts";
import { indexPageIntoSearch } from "../src/core/page-index.ts";
import { addLink } from "../src/core/links.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { deterministicEmbedQuery } from "./det-embed.ts";
setDefaultTimeout(60_000);
let tmp: string; let storage: Storage;
beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-budget-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  const page = async (slug: string, title: string, body: string) => {
    await putPage(storage, { slug, title, markdown_body: body });
    await indexPageIntoSearch(storage, { slug, title, markdown_body: body }, { embedFn: deterministicEmbedQuery });
  };
  await page("notes/pricing-2024", "Prices of the first year", "Workshop pricing daily rate. The workshop pricing daily rate is 900.");
  await page("notes/pricing-2025", "Rates", `Our workshop has a new daily rate of 1100, see the pricing sheet. ${"Travel and catering are extra. ".repeat(6)}`);
  await page("life/diary/2026-01-02", "Day", "quiet");
  // A long page that leads the harbour search, above an old page and the one that replaces it.
  await page("notes/harbour-zebra", "Harbour mooring fee", `Harbour mooring fee: the zebra sheet. ${"The harbour mooring fee is listed by berth. ".repeat(12)}`);
  await page("notes/harbour-a", "First list", "Harbour mooring fee, yearly contract. The yearly contract costs 900.");
  await page("notes/harbour-b", "Second list", "The harbour asks a mooring fee of 1100 with a new contract.");
});
afterAll(async () => { await storage.close(); rmSync(tmp, { recursive: true, force: true }); });
const run = async (name: string, args: Record<string, unknown>, remote = false) => {
  const r = await dispatchTool(storage, { name, arguments: args }, { embedQuery: deterministicEmbedQuery, ...(remote ? { authInfo: { token: "t", clientId: "r", scopes: ["read"], isPublic: false } } : {}) } as never);
  if (r.isError) throw new Error(r.content[0]!.text);
  return JSON.parse(r.content[0]!.text);
};
const q = "workshop pricing daily rate";
const asks: Array<[string, Record<string, unknown>]> = [
  ["search", { q: `${q} -zebra`, token_budget: 40 }],
  ["query", { q: `${q} -zebra`, token_budget: 40 }],
  ["query", { q, refine: "daily rate", token_budget: 40 }],
];
it("keeps results after the swap", async () => {
  const count = async () => Promise.all(asks.map(([n, a]) => run(n, a).then((b) => (b.hits ?? b.results).length)));
  const before = await count();
  await addLink(storage, { source_slug: "notes/pricing-2025", target_slug: "notes/pricing-2024", type: "supersedes" });
  expect(before.every((n) => n > 0)).toBe(true);
  expect(await count()).toEqual(before);
});
// Value: protects=the page in force leads among the rows the caller gets; fails_when=the stage counts rows
// the caller never sees (excluded ones, or the order before a refined query's fusion).
it("puts the replacement first when a long row above the pair is excluded, and only within a refined result", async () => {
  const h = "harbour mooring fee";
  const harbour: Array<[string, Record<string, unknown>]> = [
    ["search", { q: `${h} -zebra`, token_budget: 60 }],
    ["query", { q: `${h} -zebra`, token_budget: 60 }],
    ["query", { q: h, refine: "harbour mooring -zebra", token_budget: 60 }],
  ];
  const order = () => Promise.all(harbour.map(([n, a]) => run(n, a).then((b) =>
    (b.hits as Array<{ sourcePath: string }>).map((r) => r.sourcePath.replace("page://notes/harbour-", "")).slice(0, 2))));
  expect((await run("search", { q: h })).hits[0].sourcePath).toBe("page://notes/harbour-zebra");
  expect(await order()).toEqual(harbour.map(() => ["a", "b"]));
  await addLink(storage, { source_slug: "notes/harbour-b", target_slug: "notes/harbour-a", type: "supersedes" });
  expect(await order()).toEqual(harbour.map(() => ["b", "a"]));
  // Only the first row of the fusion is returned: its replacement is named there, not put in its place.
  const one = (await run("query", { q: h, refine: "yearly contract", refine_weight: 9, k: 1 })).hits;
  expect(one.map((r: Record<string, unknown>) => [r["sourcePath"], r["superseded_by"]])).toEqual([["page://notes/harbour-a", "notes/harbour-b"]]);
});
it("sources_status leaves a diary out for a remote reader", async () => {
  const n = async (remote: boolean) => (await run("sources_status", { id: "default" }, remote)).health.document_count;
  expect(await n(false) - await n(true)).toBe(1);
});
