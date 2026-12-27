import { useId } from "react";

/** The account's name typed out before something that cannot be taken back (confirmMatches in lib/accounts.ts). */
export function NameConfirm({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  const id = useId();
  return (
    <div className="confirm-field">
      <label htmlFor={id}>Type the account name to confirm</label>
      <p className="hint" id={`${id}-hint`}>It is <span className="mono">{label}</span>.</p>
      <input
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete="off"
        spellCheck={false}
        aria-describedby={`${id}-hint`}
      />
    </div>
  );
}
