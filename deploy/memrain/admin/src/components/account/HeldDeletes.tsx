import { useState } from "react";
import { plural, providerLabel } from "../../lib/accounts.ts";
import { Dialog } from "../Dialog.tsx";
import { InfoTip } from "../InfoTip.tsx";
import type { AccountCalls, PickedAccount } from "./calls.ts";

/** Deletions one sync held for a yes: more went at the provider at once than the safety limit lets through. */
export function HeldDeletes({ account: a, count, calls, onDone }: {
  account: PickedAccount;
  count: number;
  calls: AccountCalls;
  onDone: (message: string) => void;
}) {
  // The number the dialog was opened with: the list behind it may load a new one meanwhile, and that one was not agreed to.
  const [sure, setSure] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (count === 0) return null;
  const items = plural(count, "item", "items");
  const asked = plural(sure ?? count, "item", "items");
  const it = count === 1 ? "it" : "them";
  const provider = providerLabel(a.provider);

  const answer = async (keep: boolean, count: number) => {
    setSure(null);
    setBusy(true);
    setError("");
    try {
      if (keep) {
        const r = await calls.send<{ kept: number }>(a.id, "deletions/reject", { count });
        onDone(`Kept ${plural(r.kept, "item", "items")}. A later sync asks again only if ${r.kept === 1 ? "it is" : "they are"} still gone.`);
      } else {
        const r = await calls.send<{ confirmed: number }>(a.id, "deletions/confirm", { count });
        onDone(`Confirmed: ${plural(r.confirmed, "item", "items")} gone at ${provider} ${r.confirmed === 1 ? "is" : "are"} deleted on the next sync.`);
      }
    } catch (e) {
      // The list behind this card has the new number: it is read again, and the question stands.
      if (calls.codeOf(e) === "stale_preview") onDone("More changes arrived while you were looking. The number is updated; check it and choose again.");
      else setError(calls.errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="account-attention warning-bar">
      <span>
        {items} {count === 1 ? "is" : "are"} gone at {provider}. Nothing is deleted here until you choose.{" "}
        <InfoTip label="held deletions">One sync wanted to delete more than the safety limit allows, so it stopped and asks you first.</InfoTip>
        {error && <span className="error-text" role="alert"> {error}</span>}
      </span>
      <span className="attention-actions">
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void answer(true, count)}>Keep {it}</button>
        <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={() => setSure(count)}>Delete the {items}…</button>
      </span>
      {sure !== null && (
        <Dialog title={`Delete ${asked} from ${a.label}?`} onClose={() => setSure(null)}>
          <p className="dialog-text">
            {provider} no longer has {sure === 1 ? "it" : "them"}, or {sure === 1 ? "it is" : "they are"} older than you keep. The next sync deletes {sure === 1 ? "its page" : "their pages"} and
            facts for good and keeps a receipt without the text.
          </p>
          <div className="dialog-actions">
            <button type="button" className="btn btn-secondary" onClick={() => setSure(null)}>Cancel</button>
            <button type="button" className="btn btn-danger" onClick={() => void answer(false, sure)}>Delete {asked}</button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
