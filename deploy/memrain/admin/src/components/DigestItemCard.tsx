import { useCallback, useEffect, useState } from "react";
import { fmtAgo, fmtDate, fmtDue } from "../lib/format.ts";
import type { DigestItem } from "../admin-types.ts";
import { SourceLink } from "./SourceLink.tsx";

// One morning digest item, opened from a link in a Slack, Teams, Google Chat
// or email digest. The server checks the session, that the item is from the
// owner's digest and that it may be changed.

type Action = "done" | "not_needed" | "later" | "reopen";

/** What Later offers, in days. */
const LATER: Array<[number, string]> = [[7, "In 1 week"], [14, "In 2 weeks"], [30, "In 1 month"]];

const STATUS: Record<string, string> = { open: "Still on your list.", done: "Marked done.", dropped: "Marked not needed." };

export function DigestItemCard({ refId, load, act }: {
  refId: string | null;
  load: (ref: string) => Promise<{ item: DigestItem }>;
  act: (ref: string, action: Action, days?: number) => Promise<{ item: DigestItem; result: string }>;
}) {
  const [item, setItem] = useState<DigestItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const fetchItem = useCallback(async () => {
    if (refId === null) return;
    setError("");
    try {
      setItem((await load(refId)).item);
    } catch {
      setError("This item is not in your digest, or the link has expired.");
    }
  }, [refId, load]);
  useEffect(() => { void fetchItem(); }, [fetchItem]);

  const run = async (action: Action, days?: number) => {
    if (refId === null) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const r = await act(refId, action, days);
      setItem(r.item);
      setMessage(r.result === "already" ? "That item had changed already." : action === "reopen" ? "Back on your list."
        : action === "later" ? "Put off. It comes back by itself, or when a newer message arrives." : "Done. Undo if that was wrong.");
    } catch {
      setError("This item cannot be changed from here.");
    } finally {
      setBusy(false);
    }
  };

  if (refId === null) return <p className="error-text" role="alert">This link does not name a digest item.</p>;
  return (
    <section className="panel" aria-label="Digest item">
      {error && <p className="error-text" role="alert">{error}</p>}
      {!item && !error && <p className="muted" aria-busy="true">Loading…</p>}
      {item && (
        <>
          <h3 className="panel-title">
            {item.n}. {item.name !== null ? <><b>{item.name}</b>{item.title ? ` — ${item.title}` : ""}</> : item.title}
          </h3>
          <p className="muted small">
            Opened {fmtAgo(item.opened_at, Date.now())}{item.due_at ? ` · due ${fmtDue(item.due_at)}` : ""} · {item.postponed_until ? `Back on ${fmtDate(item.postponed_until, new Date(), "UTC")}.` : STATUS[item.status] ?? item.status}
          </p>
          {message && <p className="hint" role="status">{message}</p>}
          {!item.can_change && <p className="muted small">This item can be read here, but not changed.</p>}
          <div className="account-actions">
            {item.can_change && item.status === "open" && !item.postponed_until && (
              <>
                <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void run("done")}>✓ Done</button>
                <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void run("not_needed")}>✕ No need</button>
              </>
            )}
            {item.can_undo && <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void run("reopen")}>↩ Undo</button>}
            <SourceLink url={item.source_url} className="btn btn-secondary btn-sm" />
          </div>
          {item.can_change && item.status === "open" && !item.postponed_until && (
            <div className="account-actions" role="group" aria-label="Later" style={{ marginTop: "var(--space-2)" }}>
              <span className="muted small" style={{ alignSelf: "center" }}>⏰ Later:</span>
              {LATER.map(([days, label]) => (
                <button key={days} type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void run("later", days)}>{label}</button>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** The reference in a `digest` route's parameter (`item/<ref>`), or null. */
export function digestItemRef(param: string | null): string | null {
  const m = /^item\/([A-Za-z0-9_-]{16})$/.exec(param ?? "");
  return m ? m[1]! : null;
}
