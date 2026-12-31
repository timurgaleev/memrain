import { useCallback, useEffect, useId, useState } from "react";
import { InfoTip } from "./InfoTip.tsx";
import { errorSentence } from "../lib/error-text.ts";
import { fmtAgo, fmtDate } from "../lib/format.ts";
import type { SetAsideItem, SetAsideKind, SetAsidePage } from "../lib/set-aside.ts";

// "What Memrain set aside": the loops the reply judge closed, the promises set
// aside as too old or as automated mail, and the ones the reader closed or put
// off, with Bring back, on the admin's Notifications
// page; the caller passes the calls.

const TABS: Array<[SetAsideKind, string]> = [["judge", "By Memrain"], ["not_needed", "Not needed"], ["done", "Done"], ["later", "Later"]];
const EMPTY: Record<SetAsideKind, string> = {
  judge: "Memrain has set nothing aside.",
  not_needed: "Nothing marked not needed.",
  done: "Nothing marked done.",
  later: "Nothing put off for later.",
};

export function SetAsideList({ load, bringBack }: {
  load: (kind: SetAsideKind, cursor: string | null) => Promise<SetAsidePage>;
  bringBack: (id: number) => Promise<unknown>;
}) {
  const titleId = useId();
  const [kind, setKind] = useState<SetAsideKind>("judge");
  return (
    <section className="panel mt-4" aria-labelledby={titleId}>
      <div className="panel-head">
        <h2 className="panel-title" id={titleId}>
          What Memrain set aside{" "}
          <InfoTip label="What Memrain set aside">
            Memrain leaves out of your morning digest the emails and messages it finds need no answer from you, promises
            older than you keep them with nothing new about them, promises read out of automated mail, and the items you
            marked No need or Done. It asks you once about a recent promise before it sets it aside. Items you put off with Later
            come back by themselves on their day, or when a newer message arrives. Bring back puts one on your list again: it shows in your next digest, and Memrain does not set it aside again until a newer message arrives in that conversation.
          </InfoTip>
        </h2>
        <div className="segmented" role="group" aria-label="Show">
          {TABS.map(([k, label]) => (
            <button key={k} className={kind === k ? "active" : ""} aria-pressed={kind === k} onClick={() => setKind(k)}>{label}</button>
          ))}
        </div>
      </div>
      {/* Its own rows, cursor and requests per tab: a late answer for the tab just left lands nowhere. */}
      <SetAsideRows key={kind} kind={kind} load={load} bringBack={bringBack} />
    </section>
  );
}

function SetAsideRows({ kind, load, bringBack }: {
  kind: SetAsideKind;
  load: (kind: SetAsideKind, cursor: string | null) => Promise<SetAsidePage>;
  bringBack: (id: number) => Promise<unknown>;
}) {
  const [items, setItems] = useState<SetAsideItem[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const fetchPage = useCallback(async (cursor: string | null) => {
    setBusy(true);
    setError("");
    try {
      const page = await load(kind, cursor);
      setItems((prev) => (cursor === null || prev === null ? page.items : [...prev, ...page.items]));
      setNext(page.next_cursor);
    } catch (e) {
      setError(errorSentence(e));
    } finally {
      setBusy(false);
    }
  }, [kind, load]);

  useEffect(() => { void fetchPage(null); }, [fetchPage]);

  const back = async (item: SetAsideItem) => {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await bringBack(item.id);
      setItems((prev) => prev?.filter((i) => i.id !== item.id) ?? null);
      setMessage(`"${item.subject}" is back on your list.`);
    } catch (e) {
      setError(e instanceof Error && e.message === "already_open" ? "That item is already back on your list." : "Could not bring it back. Reload and try again.");
    } finally {
      setBusy(false);
    }
  };

  const now = Date.now();
  return (
    <>
      {message && <p className="hint" role="status">{message}</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
      {items === null ? (
        error ? <button className="btn btn-secondary btn-sm" onClick={() => void fetchPage(null)}>Retry</button> : <div className="skeleton" aria-busy="true" aria-label="Loading"><span /><span /></div>
      ) : items.length === 0 && next === null ? (
        <div className="empty-note">{EMPTY[kind]}</div>
      ) : (
        <div className="table-wrap">
          <table className="stack-table">
            <thead>
              <tr><th>What</th><th>{kind === "later" ? "Back on" : "Closed"}</th><th>Why</th><th><span className="sr-only">Actions</span></th></tr>
            </thead>
            <tbody>
              {items.map((i) => (
                <tr key={i.id}>
                  <th scope="row">
                    {i.name !== null && <strong>{i.name}</strong>}
                    {i.name !== null && ": "}
                    {i.subject}
                  </th>
                  <td data-label={i.back_on !== null ? "Back on" : "Closed"}>
                    {i.back_on !== null ? fmtDate(i.back_on, new Date(), "UTC") : fmtAgo(i.closed_at, now)}
                    {i.back_on === null && <div className="muted small">{i.closed_by === "memrain" ? "by Memrain" : "by you"}</div>}
                  </td>
                  <td data-label="Why">{i.reason ?? (i.kind === "done" ? "You marked it done." : i.kind === "not_needed" ? "You marked it not needed." : i.kind === "later" ? "You put it off." : "No reason kept")}</td>
                  <td className="row-actions">
                    <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void back(i)}>Bring back</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {next !== null && (
        <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void fetchPage(next)}>Show more</button>
      )}
    </>
  );
}
