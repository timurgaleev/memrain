/** One page of a list as its route gives it. */
export interface ListPage<T, M = unknown> {
  items: T[];
  next: string | null;
  /** The order this page would continue is gone. */
  expired?: boolean;
  /** What came beside the rows. */
  meta?: M;
}

/** The most rows a list route serves in one page; some serve fewer. */
const PAGE_MAX = 500;

/**
 * The first `want` rows of a list, however few the route gives at once. `want` is asked before every page: a "Show
 * more" may have made the list longer meanwhile. Up to `one` rows, a page's worth, one answer is enough, short or not.
 * What came with the first page stands for the whole list.
 */
export async function readShown<T, M>(page: (cursor: string | null, limit: number) => Promise<ListPage<T, M>>, want: () => number, one: number): Promise<ListPage<T, M>> {
  const all = await page(null, Math.min(want(), PAGE_MAX));
  while (want() > one && all.next !== null && all.items.length < want()) {
    const more = await page(all.next, Math.min(want() - all.items.length, PAGE_MAX));
    // An order gone between two pages, or an empty page: what came so far, and the button for the rest.
    if (more.expired || more.items.length === 0) break;
    all.items = [...all.items, ...more.items];
    all.next = more.next;
  }
  return all;
}
