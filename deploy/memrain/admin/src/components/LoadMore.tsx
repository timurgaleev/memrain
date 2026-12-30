import { describeError, type GrowingList, type PagedList } from "../hooks.ts";
import { fmtInt } from "../lib/format.ts";

/** The button under a paged list, and why its next page did not come. */
export function LoadMore({ list, left }: { list: Pick<PagedList<unknown>, "hasMore" | "loadingMore" | "loadMore" | "moreError">; /** How many wait, where it is known. */ left?: number }) {
  if (!list.hasMore) return null;
  return (
    <>
      {list.moreError != null && <p className="error-text" role="alert">The next ones could not be loaded. {describeError(list.moreError)}</p>}
      <button type="button" className="btn btn-secondary btn-sm mt-2" disabled={list.loadingMore} onClick={list.loadMore}>
        {list.loadingMore ? "Loading…" : list.moreError != null ? "Try again" : left === undefined ? "Show more" : `Show more (${fmtInt(Math.max(left, 1))} left)`}
      </button>
    </>
  );
}

/** Under a list the server cuts at a number: more of it, or that this is where it ends. `shown` is how many rows came. */
export function ShowMore({ list, shown }: { list: Pick<GrowingList<unknown>, "asked" | "max" | "growing" | "more">; shown: number }) {
  if (shown < list.asked) return null;
  if (list.asked >= list.max) return <p className="muted small mt-2">Only the first {fmtInt(list.max)} are shown here.</p>;
  return <button type="button" className="btn btn-secondary btn-sm mt-2" disabled={list.growing} onClick={list.more}>{list.growing ? "Loading…" : "Show more"}</button>;
}
