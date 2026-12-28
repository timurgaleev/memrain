import type { ReactNode, Ref } from "react";
import { InfoTip } from "./InfoTip.tsx";

/** A list typed one entry per line: its label with the help, the box, what is wrong with it, and a hint. */
export function EntryList({ id, boxRef, label, about, help, hint, wrong, rows, value, readOnly, names = false, onChange }: {
  id: string;
  boxRef?: Ref<HTMLTextAreaElement>;
  label: string;
  /** What the (i) is about, for a screen reader. */
  about: string;
  help: ReactNode;
  hint: string;
  wrong: string | null;
  rows: number;
  value: string;
  readOnly: boolean;
  /** People's names: a phone starts each word with a capital. */
  names?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <div className="field field-wide">
      <span className="label-row">
        <label htmlFor={id}>{label}</label>
        <InfoTip label={about}>{help}</InfoTip>
      </span>
      <textarea
        id={id}
        ref={boxRef}
        rows={rows}
        value={value}
        readOnly={readOnly}
        autoComplete="off"
        autoCapitalize={names ? "words" : "none"}
        spellCheck={false}
        aria-invalid={wrong !== null}
        aria-describedby={`${id}-hint${wrong === null ? "" : ` ${id}-error`}`}
        onChange={(e) => onChange(e.target.value)}
      />
      {wrong !== null && <p className="error-text" id={`${id}-error`} role="alert">{wrong}</p>}
      <p className="hint" id={`${id}-hint`}>{hint}</p>
    </div>
  );
}
