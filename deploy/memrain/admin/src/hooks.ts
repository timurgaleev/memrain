import { useCallback, useEffect, useRef, useState } from "react";
import { errorSentence } from "./lib/error-text.ts";
import { readShown, type ListPage } from "./lib/list-page.ts";
import { ToolError, ToolShapeError } from "./lib/tool-result.ts";

export type AsyncStatus = "loading" | "ok" | "error";

export interface AsyncState<T> {
  status: AsyncStatus;
  data: T | null;
  error: unknown;
  /** ms epoch of the last successful load; null before the first. */
  updatedAt: number | null;
  /** Reads it again; done once this answer is there or a newer read took its place. */
  reload: () => Promise<void>;
}

/**
 * Loads `fn` when `deps` change and, with `intervalMs`, polls while the tab is
 * visible (one catch-up fetch when it becomes visible again). A failed refresh
 * keeps the previous data so a tile can show it as stale beside the error; the
 * next success clears the error. A superseded request is aborted and its
 * answer ignored.
 */
export function useAsync<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  deps: readonly unknown[],
  opts: { intervalMs?: number; enabled?: boolean } = {},
): AsyncState<T> {
  const { intervalMs, enabled = true } = opts;
  const [state, setState] = useState<Omit<AsyncState<T>, "reload">>({
    status: "loading", data: null, error: null, updatedAt: null,
  });
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const seq = useRef(0);
  const ctrl = useRef<AbortController | null>(null);

  const run = useCallback(() => {
    ctrl.current?.abort();
    const c = new AbortController();
    ctrl.current = c;
    const mine = ++seq.current;
    setState((s) => (s.data === null ? { ...s, status: "loading" } : s));
    return fnRef.current(c.signal).then(
      (data) => {
        if (mine !== seq.current) return;
        setState({ status: "ok", data, error: null, updatedAt: Date.now() });
      },
      (error: unknown) => {
        if (mine !== seq.current || c.signal.aborted) return;
        setState((s) => ({ ...s, status: "error", error }));
      },
    );
  }, []);

  useEffect(() => {
    if (!enabled) return;
    setState({ status: "loading", data: null, error: null, updatedAt: null });
    run();
    let timer: ReturnType<typeof setInterval> | undefined;
    const onVisible = () => { if (!document.hidden) run(); };
    if (intervalMs) {
      timer = setInterval(() => { if (!document.hidden) run(); }, intervalMs);
      document.addEventListener("visibilitychange", onVisible);
    }
    return () => {
      if (timer) clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      ctrl.current?.abort();
      seq.current += 1;
    };
  }, [...deps, enabled, intervalMs]);

  return { ...state, reload: run };
}

/** One readable line for any failure the panel can hit. */
export function describeError(e: unknown): string {
  if (e instanceof ToolError) {
    if (e.code === "rate_limited") return `Search paused, try again in ${e.retryAfterS ?? 2}s.`;
    if (e.code === "unauthorized") return "Session expired. Sign in again.";
    if (e.code === "not_found" && e.message && e.message !== e.code) return e.message;
    const base = e.message && e.message !== e.code ? `${e.code}: ${e.message}` : e.code;
    return e.suggestion ? `${base}. ${e.suggestion}` : base;
  }
  if (e instanceof ToolShapeError) return "The server answered in an unexpected shape.";
  return errorSentence(e);
}

/** Keeps a value only after it has stopped changing for `ms`. */
export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(setV, ms, value);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/** A clock that ticks so "updated Xs ago" labels stay current. */
export function useNow(ms = 5000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export interface PagedList<T, M = unknown> extends AsyncState<{ items: T[]; /** What came with the last page read: the count, the settings beside the list. */ meta: M | null }> {
  /** The server has more rows after the last one shown. */
  hasMore: boolean;
  loadingMore: boolean;
  /** Why the last "Show more" brought nothing; null once it did. */
  moreError: unknown;
  loadMore: () => void;
}

/**
 * A list read a page at a time. The first page loads when `deps` change (a new
 * search starts over); `loadMore` appends the next page; `reload` and the poll
 * read again as many rows as are shown, page after page, so a change made
 * further down the list does not drop the rows below the first page. A next
 * page that is `expired` (the order it continues is gone) reads the whole list
 * again, with the page asked for, in place of the rows shown. An answer to a
 * question no longer asked changes nothing.
 */
export function usePagedList<T, M = unknown>(
  fetchPage: (cursor: string | null, limit: number, signal: AbortSignal | null) => Promise<ListPage<T, M>>,
  deps: readonly unknown[],
  opts: { pageSize?: number; intervalMs?: number } = {},
): PagedList<T, M> {
  const pageSize = opts.pageSize ?? 50;
  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;
  const shown = useRef(pageSize);
  // The "Show more" on its way, so a new search can call it off.
  const asking = useRef<AbortController | null>(null);
  const [extra, setExtra] = useState<(ListPage<T, M> & { base: number | null }) | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<unknown>(null);
  // Declared before the first page's load, so a new search starts from one page again.
  useEffect(() => {
    shown.current = pageSize;
    setMoreError(null);
    setLoadingMore(false);
    return () => { asking.current?.abort(); asking.current = null; };
  }, deps);
  const first = useAsync(
    (signal) => readShown((cursor, limit) => fetchRef.current(cursor, limit, signal), () => Math.max(shown.current, pageSize), pageSize),
    deps,
    opts.intervalMs !== undefined ? { intervalMs: opts.intervalMs } : {},
  );
  const base = useRef(first.updatedAt);
  base.current = first.updatedAt;
  // Rows appended to an older first page do not belong to the new one.
  const tail = extra !== null && extra.base === first.updatedAt ? extra : null;
  const items = first.data === null ? null : [...first.data.items, ...(tail?.items ?? [])];
  const next = tail ? tail.next : first.data?.next ?? null;

  const loadMore = useCallback(() => {
    if (next === null || items === null || loadingMore) return;
    const from = first.updatedAt;
    const mine = new AbortController();
    asking.current = mine;
    setLoadingMore(true);
    setMoreError(null);
    fetchRef.current(next, pageSize, mine.signal).then(
      (page) => {
        if (mine.signal.aborted) return;
        shown.current = items.length + (page.expired ? pageSize : page.items.length);
        // Read again meanwhile: this page may not follow the rows shown now.
        if (page.expired || base.current !== from) {
          first.reload();
          return;
        }
        setExtra((prev) => ({ ...page, items: [...(prev !== null && prev.base === from ? prev.items : []), ...page.items], base: from }));
      },
      // A failed page appends nothing; the button stays for another try.
      (e: unknown) => { if (!mine.signal.aborted) setMoreError(e ?? "failed"); },
    ).finally(() => { if (!mine.signal.aborted) setLoadingMore(false); });
  }, [next, items, loadingMore, first.updatedAt, first.reload, pageSize]);

  return {
    status: first.status,
    error: first.error,
    updatedAt: first.updatedAt,
    reload: first.reload,
    data: items === null ? null : { items, meta: tail?.meta ?? first.data?.meta ?? null },
    hasMore: next !== null,
    loadingMore,
    moreError,
    loadMore,
  };
}

export interface GrowingList<T> extends AsyncState<T> {
  /** How many rows were asked for, and the most the server gives. */
  asked: number;
  max: number;
  growing: boolean;
  more: () => void;
}

/** A list with a limit and no cursor: `more` reads it again with a longer one, keeping what is shown until it is there. */
export function useGrowingList<T>(
  load: (limit: number, signal: AbortSignal) => Promise<T>, deps: readonly unknown[], { start, max }: { start: number; max: number },
): GrowingList<T> {
  const want = useRef(start);
  const [growing, setGrowing] = useState(false);
  // Declared before the load, so a new list starts short again.
  useEffect(() => { want.current = start; }, deps);
  const { data, reload, ...state } = useAsync(async (signal) => {
    const asked = want.current;
    try {
      return { asked, value: await load(asked, signal) };
    } finally {
      setGrowing(false);
    }
  }, deps);
  const more = useCallback(() => {
    want.current = Math.min(want.current * 4, max);
    setGrowing(true);
    reload();
  }, [max, reload]);
  return { ...state, reload, data: data === null ? null : data.value, asked: data?.asked ?? start, max, growing, more };
}
