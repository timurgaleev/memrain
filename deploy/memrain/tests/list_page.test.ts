/** What a list in the panels reads again when it refreshes (admin/src/lib/list-page.ts). */
import { describe, expect, it } from "bun:test";
import { readShown, type ListPage } from "../admin/src/lib/list-page.ts";

/** A route that gives at most `max` rows at once, and what it was asked. */
function route(rows: number, max: number) {
  const asked: Array<[string | null, number]> = [];
  const page = async (cursor: string | null, limit: number): Promise<ListPage<number, number>> => {
    asked.push([cursor, limit]);
    const from = Number(cursor ?? 0);
    const end = Math.min(from + Math.min(limit, max), rows);
    return { items: Array.from({ length: end - from }, (_, i) => from + i), next: end < rows ? String(end) : null, meta: rows };
  };
  return { asked, page };
}

// Value: protects=the rows somebody opened with "Show more" staying there when the list refreshes itself; fails_when=the
// refresh stops at the most one answer of the route holds; why_new=the poll asked once and lost the rest; seam=none
describe("readShown", () => {
  it("reads as many rows as are shown, however few the route gives at once", async () => {
    const r = route(1000, 100);
    const got = await readShown(r.page, () => 250, 50);
    expect([got.items.length, got.items.at(-1), got.next, got.meta]).toEqual([250, 249, "250", 1000]);
    expect(r.asked).toEqual([[null, 250], ["100", 150], ["200", 50]]);
  });

  it("reads one page when that is enough, and stops where the list ends", async () => {
    const one = route(1000, 500);
    expect((await readShown(one.page, () => 50, 50)).items).toHaveLength(50);
    expect(one.asked).toHaveLength(1);
    const short = route(1000, 3);
    expect((await readShown(short.page, () => 50, 50)).items).toHaveLength(3);
    expect(short.asked).toHaveLength(1);
    expect(await readShown(route(120, 100).page, () => 250, 50)).toMatchObject({ next: null, meta: 120 });
  });

  it("keeps what came when the order is gone halfway, and grows with a list that grew meanwhile", async () => {
    const r = route(1000, 100);
    const gone = await readShown(async (c, n) => c === null ? r.page(c, n) : { items: [], next: null, expired: true }, () => 250, 50);
    expect([gone.items.length, gone.next]).toEqual([100, "100"]);
    let want = 100;
    const grew = await readShown(async (c, n) => { const p = await r.page(c, n); want = 200; return p; }, () => want, 50);
    expect(grew.items).toHaveLength(200);
  });
});
