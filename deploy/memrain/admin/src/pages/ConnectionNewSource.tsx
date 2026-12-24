import { useId, useState } from "react";
import { automationApi } from "../api-automation.ts";
import { idFromName } from "../lib/access.ts";
import { InfoTip } from "../components/InfoTip.tsx";
import { actionError } from "./connection-actions.ts";

/**
 * "New source" inside a provider's connect form: a name, and an empty source
 * of the kind the ticked services save into. It is not a form of its own (it
 * sits in one), so Enter in the field adds the source and connects nothing.
 */
export function NewSource({ kind, ownerOnly, disabled, onAdded }: {
  kind: string;
  /** For a person's own messages: nobody but the owner may read the source. */
  ownerOnly: boolean;
  disabled: boolean;
  onAdded: (id: string) => void;
}) {
  const fieldId = useId();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const id = idFromName(name);

  const add = async () => {
    if (id === "" || busy || disabled) return;
    setBusy(true);
    setError("");
    try {
      await automationApi.addSource(id, kind, ownerOnly);
      onAdded(id);
    } catch (e) {
      setError(actionError(e));
      setBusy(false);
    }
  };

  return (
    <div className="new-source">
      <div className="field">
        <span className="label-row">
          <label htmlFor={fieldId}>Name of the new source</label>
          <InfoTip label="A new source">
            A source is the place an account's pages are kept in, so you can decide who reads them.
            {ownerOnly ? " This one is only for you: nobody else can read it." : " It starts empty, and it is not deleted when you disconnect the account."}
          </InfoTip>
        </span>
        <input
          id={fieldId} type="text" value={name} autoComplete="off" spellCheck={false} maxLength={60} placeholder="e.g. Work mail" disabled={disabled}
          aria-invalid={error !== "" || undefined}
          onChange={(e) => { setName(e.target.value); setError(""); }}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void add(); } }}
        />
      </div>
      <button type="button" className="btn btn-secondary" disabled={disabled || busy || id === ""} onClick={() => void add()}>
        {busy ? "Adding…" : "Add source"}
      </button>
      {id !== "" && id !== name.trim() && <p className="hint">It will be saved as <span className="mono">{id}</span>.</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
    </div>
  );
}
