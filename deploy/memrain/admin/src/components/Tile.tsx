import React from "react";
import type { AsyncState } from "../hooks.ts";
import { describeError } from "../hooks.ts";
import { fmtAgo, fmtTime } from "../lib/format.ts";

interface Props<T> {
  title: string;
  /** Window the figures cover, e.g. "last 24h" or "today (UTC)". */
  window?: string;
  /** A help control placed after the title. */
  help?: React.ReactNode;
  state: AsyncState<T>;
  intervalMs: number;
  now: number;
  isEmpty?: (d: T) => boolean;
  emptyText?: string;
  className?: string;
  children: (d: T) => React.ReactNode;
}

/** Why a read failed, with Retry; when something older stays on screen under it, from when that is. */
function Failed({ state, older }: { state: AsyncState<unknown>; older: boolean }) {
  return (
    <div className={`tile-error${older ? " tile-error-inline" : ""}`}>
      <span>{describeError(state.error)}</span>
      {older && state.updatedAt !== null && <span>What you see is from {fmtTime(new Date(state.updatedAt).toISOString())}.</span>}
      <button className="btn-link" onClick={state.reload}>Retry</button>
    </div>
  );
}

// A panel section with five states: loading (skeleton), empty (says why),
// error (inline, with retry), stale (older than two refreshes: dimmed, with
// its age) and ok. A refresh that fails keeps the last good figures visible,
// under the failure and with their time; "nothing here" is never kept, since
// nobody can say it still holds.
export function Tile<T>({ title, window: win, help, state, intervalMs, now, isEmpty, emptyText, className, children }: Props<T>) {
  const stale = state.updatedAt !== null && now - state.updatedAt > intervalMs * 2;
  const failed = state.status === "error";
  const body = (() => {
    if (state.data === null) {
      return failed ? <Failed state={state} older={false} /> : (
        <div className="skeleton" aria-busy="true" aria-label="Loading">
          <span /><span /><span />
        </div>
      );
    }
    if (isEmpty?.(state.data)) return failed ? <Failed state={state} older={false} /> : <div className="tile-empty">{emptyText ?? "Nothing here yet."}</div>;
    return <>{failed && <Failed state={state} older />}{children(state.data)}</>;
  })();
  return (
    <section className={`tile${stale ? " tile-stale" : ""}${className ? ` ${className}` : ""}`}>
      <header className="tile-head">
        <h2 className="tile-title">{title}{help && <> {help}</>}</h2>
        {win && <span className="tile-window">{win}</span>}
      </header>
      {body}
      {stale && <div className="tile-age">updated {fmtAgo(new Date(state.updatedAt ?? 0).toISOString(), now)}</div>}
    </section>
  );
}

/** Loading / error / empty wrapper for explorer sections (no tile chrome). `old`: the last read failed, so `children` must not call anything well or empty. */
export function Section<T>({ state, isEmpty, emptyText, children }: {
  state: AsyncState<T>;
  isEmpty?: (d: T) => boolean;
  emptyText?: React.ReactNode;
  children: (d: T, old: boolean) => React.ReactNode;
}) {
  const failed = state.status === "error";
  if (state.data === null) {
    if (failed) return <Failed state={state} older={false} />;
    return <div className="skeleton" aria-busy="true" aria-label="Loading"><span /><span /></div>;
  }
  if (isEmpty?.(state.data)) return failed ? <Failed state={state} older={false} /> : <div className="empty-note">{emptyText ?? "Nothing here."}</div>;
  return <>{failed && <Failed state={state} older />}{children(state.data, failed)}</>;
}
