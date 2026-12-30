import { useId, useRef, useState, type ReactNode } from "react";
import type { AsyncState, PagedList } from "../hooks.ts";
import { errorSentence } from "../lib/error-text.ts";
import { useListFilter } from "./ListFilter.tsx";
import { useConfirm } from "./Confirm.tsx";
import { Section } from "./Tile.tsx";
import { LoadMore } from "./LoadMore.tsx";

/** One of the two answers a waiting item takes. */
export interface Answer<T> {
  label: string;
  /** Read by a screen reader: the answer and the item it is about. */
  aria: (item: T) => string;
  /** Red for an answer that takes the item away. */
  danger?: boolean;
  /** Asked before even one item is answered, for an answer this page cannot take back: what it means. */
  confirm?: string;
  /** Sends the answer; `ok` false when the server did not do what was asked. */
  send: (item: T) => Promise<{ ok: boolean; message: string }>;
}

interface Props<T> {
  title: ReactNode;
  /** What the group is called in the search field and in counts: "documents". */
  noun: string;
  state: AsyncState<unknown>;
  items: readonly T[];
  empty: string;
  /** The item's plain name; also what a failed answer names. */
  name: (item: T) => string;
  searchText: (item: T) => string;
  waiting: (item: T) => boolean;
  /** The careful answer: first, and the main button. */
  safe: Answer<T>;
  /** Absent when there is only one thing to say. */
  other?: Answer<T>;
  /** What is shown above the buttons. */
  children: (item: T) => ReactNode;
  /** The line under an item that was already decided. */
  decided: (item: T) => ReactNode;
  /** The order of a long list the server cuts at its limit; "newest" unless said otherwise. */
  first?: "newest" | "oldest";
  /** Set when the server searches and pages the list: `items` are then the rows read so far, in `order`. */
  paged?: {
    /** Its `meta` is how many there are in all, where the server counts them. */
    list: PagedList<unknown>;
    search: string;
    onSearch: (text: string) => void;
    order: string;
    /** The items carry a text of their own, so the answers go under them instead of beside them. */
    tall?: boolean;
  };
}

/** The most the server sends in one list; more wait behind them. */
const SERVER_LIMIT = 200;

/**
 * Items waiting for the owner's yes or no: searched, 50 at a time, answered
 * one by one or several together. Answering several sends one request per
 * item, so each one still passes the server's own checks, and an item the
 * server refused is named with its reason.
 */
export function DecisionQueue<T extends { id: number | string }>({ title, noun, state, items, empty, name, searchText, waiting, safe, other, children, decided, first = "newest", paged }: Props<T>) {
  const local = useListFilter(items, `Find ${noun}`, searchText);
  const list = paged ? { shown: items, search: null, more: <LoadMore list={paged.list} {...(typeof paged.list.data?.meta === "number" ? { left: paged.list.data.meta - items.length } : {})} /> } : local;
  const searchId = useId();
  // Once the list has been longer than a page, the search stays, also while a new answer loads.
  const long = useRef(false);
  if (paged?.list.hasMore) long.current = true;
  const [picked, setPicked] = useState<ReadonlySet<number | string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string; failed: string[] } | null>(null);
  const [confirmUi, ask] = useConfirm();

  const open = list.shown.filter(waiting);
  const chosen = open.filter((i) => picked.has(i.id));
  const toggle = (id: number | string) => setPicked((p) => { const n = new Set(p); if (!n.delete(id)) n.add(id); return n; });

  const answer = async (a: Answer<T>, targets: readonly T[]) => {
    const one = targets.length === 1;
    if ((!one || a.confirm !== undefined) && !(await ask({
      title: `${a.label}: ${one ? name(targets[0]!) : `${targets.length} ${noun}`}?`,
      body: `${one ? "" : "The same answer goes to every item you ticked. "}${a.confirm ?? ""}`,
      action: one ? a.label : `${a.label} (${targets.length})`,
      danger: a.danger,
    }))) return;
    setBusy(true);
    setResult(null);
    const failed: string[] = [];
    let last = "";
    for (const t of targets) {
      const r = await a.send(t).catch((e: unknown) => ({ ok: false, message: errorSentence(e) }));
      last = r.message;
      if (!r.ok) failed.push(targets.length === 1 ? r.message : `${name(t)}: ${r.message}`);
    }
    setBusy(false);
    setPicked(new Set());
    setResult(targets.length === 1
      ? { ok: failed.length === 0, message: last, failed: [] }
      : { ok: failed.length === 0, message: `${targets.length - failed.length} of ${targets.length} done.`, failed });
    state.reload();
  };

  const button = (a: Answer<T>, main: boolean) => `btn btn-sm ${a.danger ? "btn-danger" : main ? "btn-primary" : "btn-secondary"}`;

  return (
    <section className="panel">
      <h2 className="panel-title">{title}</h2>
      {confirmUi}
      {result && (
        <div className={`${result.ok ? "notice" : "warning-bar"} queue-result`} role={result.ok ? "status" : "alert"}>
          <div>
            {result.message}
            {result.failed.length > 0 && <ul className="blocker-list">{result.failed.map((f) => <li key={f}>{f}</li>)}</ul>}
          </div>
          <button className="btn-link flash-dismiss" onClick={() => setResult(null)}>Dismiss</button>
        </div>
      )}
      {paged && (long.current || paged.search !== "") && (
        <div className="field list-search">
          <label htmlFor={searchId}>Find {noun}</label>
          <input id={searchId} type="search" value={paged.search} autoComplete="off" spellCheck={false} onChange={(e) => paged.onSearch(e.target.value)} />
        </div>
      )}
      <Section state={state} isEmpty={() => items.length === 0} emptyText={paged && paged.search !== "" ? `Nothing matches “${paged.search.trim()}”.` : empty}>
        {() => (
          <>
            {list.search}
            {paged && items.length > 1 && <p className="muted small mb-2">{paged.order}</p>}
            {open.length > 1 && (
              <div className="queue-bulk">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={chosen.length === open.length}
                    onChange={() => setPicked(chosen.length === open.length ? new Set() : new Set(open.map((i) => i.id)))}
                  />
                  {chosen.length === 0 ? `Select all ${open.length}` : `${chosen.length} selected`}
                </label>
                {chosen.length > 0 && (
                  <div className="hold-actions">
                    <button className={button(safe, true)} disabled={busy} onClick={() => answer(safe, chosen)}>{safe.label} ({chosen.length})</button>
                    {other && <button className={button(other, false)} disabled={busy} onClick={() => answer(other, chosen)}>{other.label} ({chosen.length})</button>}
                  </div>
                )}
              </div>
            )}
            <ul className="hold-list">
              {list.shown.map((i) => (
                <li key={i.id} className={`hold-row${waiting(i) && open.length > 1 ? " hold-pickable" : ""}${paged && !paged.tall ? " hold-short" : ""}`}>
                  {waiting(i) && open.length > 1 && (
                    <input type="checkbox" className="hold-pick" aria-label={`Select ${name(i)}`} checked={picked.has(i.id)} onChange={() => toggle(i.id)} />
                  )}
                  {children(i)}
                  {waiting(i) ? (
                    <div className="hold-actions">
                      <button className={button(safe, true)} disabled={busy} aria-label={safe.aria(i)} onClick={() => answer(safe, [i])}>{safe.label}</button>
                      {other && <button className={button(other, false)} disabled={busy} aria-label={other.aria(i)} onClick={() => answer(other, [i])}>{other.label}</button>}
                    </div>
                  ) : <div className="muted small">{decided(i)}</div>}
                </li>
              ))}
            </ul>
            {list.more}
            {!paged && items.length >= SERVER_LIMIT && (
              <p className="muted small mt-2">These are the {first} {SERVER_LIMIT}. {first === "newest" ? "Older" : "Newer"} ones appear once these are decided.</p>
            )}
          </>
        )}
      </Section>
    </section>
  );
}
