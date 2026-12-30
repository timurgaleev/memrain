import { useState } from "react";
import { Dialog } from "./Dialog.tsx";
import { passkeySignIn, signInErrorCopy } from "../lib/passkey-ceremony.ts";

/** Over a page whose session ended: the passkey opens a new one, and what was typed on the page stays. */
export function ConfirmItIsYou({ onDone, onOther }: { onDone: () => void; onOther: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const confirm = async () => {
    setBusy(true);
    setError("");
    try {
      await passkeySignIn();
      onDone();
    } catch (e) {
      setError(signInErrorCopy(e));
      setBusy(false);
    }
  };
  return (
    <Dialog title="Confirm it is you to continue" onClose={() => {}} keepOpen>
      <p className="dialog-text">Your session is over. Confirm with your passkey to go on. What you typed on this page stays.</p>
      {error && <p className="error-text dialog-error" role="alert">{error}</p>}
      <div className="page-actions dialog-actions">
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void confirm()}>{busy ? "Waiting for your passkey…" : "Confirm it is you"}</button>
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={onOther}>Other ways in</button>
      </div>
    </Dialog>
  );
}
