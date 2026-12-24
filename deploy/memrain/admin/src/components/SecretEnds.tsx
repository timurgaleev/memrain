import { useId, useState } from "react";
import type { ReactNode } from "react";
import { InfoTip } from "./InfoTip.tsx";
import { fmtDate } from "../lib/format.ts";

const today = () => new Date().toISOString().slice(0, 10);
/** Always with the year: the date is often two years away. */
const dayText = (day: string) => fmtDate(day, new Date(0), "UTC");

/** The optional end date in the form that saves an app. */
export function SecretEndsField({ value, wide = false, help, onChange }: { value: string; wide?: boolean; help: ReactNode; onChange: (day: string) => void }) {
  const id = useId();
  return (
    <div className={wide ? "field field-wide" : "field"}>
      <span className="label-row">
        <label htmlFor={id}>Secret ends on (optional)</label>
        <InfoTip label="when the secret ends">{help} Memrain reminds you 30 days before, and again 7 days before.</InfoTip>
      </span>
      <input id={id} type="date" min={today()} value={value} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

/**
 * The end date of a saved app's secret, changed in place without the secret.
 * `onSave` returns whether it was saved; an empty date clears it.
 */
export function SecretEnds({ day, disabled, onSave }: { day: string | null; disabled: boolean; onSave: (day: string | null) => Promise<boolean> }) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  if (draft === null) {
    return (
      <p className="dialog-text m-0">
        {day !== null && <>Secret {day > today() ? "ends" : "ended"} {dayText(day)}. </>}
        <button type="button" className="btn-link" disabled={disabled} onClick={() => setDraft(day ?? "")}>
          {day === null ? "Add the day its secret ends" : "Change date"}
        </button>
      </p>
    );
  }
  return (
    <form className="own-app-form" onSubmit={(e) => { e.preventDefault(); void onSave(draft === "" ? null : draft).then((ok) => { if (ok) setDraft(null); }); }}>
      <div className="field">
        <label htmlFor={id}>The saved secret ends on</label>
        <input id={id} type="date" min={today()} value={draft} autoFocus onChange={(e) => setDraft(e.target.value)} />
      </div>
      <div className="row">
        <button className="btn btn-secondary" type="submit" disabled={disabled || (draft === "" && day === null)}>Save date</button>
        <button className="btn-link" type="button" onClick={() => setDraft(null)}>Cancel</button>
      </div>
    </form>
  );
}

/** Whether a saved secret ends within the 30 days its reminder covers, or has ended. */
export const secretEndsSoon = (day: string | null | undefined): boolean =>
  typeof day === "string" && Date.parse(day) - Date.now() <= 30 * 86_400_000;
