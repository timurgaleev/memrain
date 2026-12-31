import { useEffect, useRef, useState } from "react";
import { errorSentence } from "../lib/error-text.ts";
import { fmtDate } from "../lib/format.ts";
import { LATER, type ActOnPromise, type PromiseAction, type PromiseResult } from "../lib/promises.ts";

const SAYS: Record<Exclude<PromiseResult["state"], "open" | "later">, string> = { done: "Marked done.", not_needed: "Marked not needed.", closed: "This was closed already." };

/**
 * Done, Not needed and Later for one promise, and Undo in their place after a click. The server looks the promise up
 * again on each click, so a page left open says how it stands now. `onState` hears of each change.
 */
export function PromiseActions({ id, title, act, onState }: { id: number; title: string; act: ActOnPromise; onState?: (state: PromiseResult["state"]) => void }) {
  const [now, setNow] = useState<PromiseResult | null>(null);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The button just pressed is gone: the keyboard goes on with the first one in its place, unless its person went on elsewhere meanwhile.
  const box = useRef<HTMLDivElement>(null);
  const moved = useRef(false);
  useEffect(() => {
    if (!moved.current || busy) return;
    moved.current = false;
    box.current?.querySelector("button")?.focus();
  }, [now, picking, busy]);

  const pick = (open: boolean) => { moved.current = true; setPicking(open); };
  const run = async (action: PromiseAction, days?: number) => {
    setBusy(true);
    setError("");
    try {
      const r = await act(id, action, days, action === "reopen" ? now?.answer : undefined);
      moved.current = document.activeElement === document.body || box.current?.contains(document.activeElement) === true;
      setNow(r);
      setPicking(false);
      onState?.(r.state);
    } catch (e) {
      setError(errorSentence(e));
    } finally {
      setBusy(false);
    }
  };
  const button = (label: string, onClick: () => void) => (
    <button key={label} type="button" className="btn btn-secondary btn-sm" disabled={busy} aria-label={`${label}: ${title}`} onClick={onClick}>{label}</button>
  );
  const state = now?.state ?? "open";
  return (
    <div className="promise-actions" ref={box} role="group" aria-label={picking ? `Put off: ${title}` : `Answers: ${title}`} aria-busy={busy}
      onKeyDown={(e) => { if (picking && e.key === "Escape") { e.stopPropagation(); pick(false); } }}>
      <span className="muted small" role="status">{state === "open" ? "" : state === "later" ? now!.back_on === null ? "Put off." : `Back on ${fmtDate(now!.back_on, new Date(), "UTC")}.` : SAYS[state]}</span>
      {state !== "open" ? state !== "closed" && button("Undo", () => void run("reopen"))
        : picking ? <>{LATER.map(([days, label]) => button(label, () => void run("later", days)))}{button("Cancel", () => pick(false))}</>
        : <>{button("Done", () => void run("done"))}{button("Not needed", () => void run("not_needed"))}{button("Later", () => pick(true))}</>}
      {error && <p className="error-text" role="alert">{error}</p>}
    </div>
  );
}
