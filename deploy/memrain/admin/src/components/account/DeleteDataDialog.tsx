import { useEffect, useState } from "react";
import { confirmMatches, deleteOutcome, plural } from "../../lib/accounts.ts";
import { fmtInt } from "../../lib/format.ts";
import { Dialog } from "../Dialog.tsx";
import type { AccountCalls, PickedAccount } from "./calls.ts";
import { NameConfirm } from "./NameConfirm.tsx";
import { Skeleton } from "./PickerFrame.tsx";

interface Preview { pages: number; chunks: number; facts: number; timeline_events: number; plan_hash: string }

/**
 * Delete everything a disconnected account brought in. The counts come from a
 * preview, and the delete carries the preview's hash: if the data changed in
 * between, the server refuses and the dialog shows the new counts.
 */
export function DeleteDataDialog({ account, kind, calls, lead, initialName = "", onClose, onDone }: {
  account: PickedAccount;
  /** "Google · Gmail": one address may stand on several accounts. */
  kind: string;
  calls: AccountCalls;
  lead?: string;
  initialName?: string;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [typed, setTyped] = useState(initialName);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = async () => {
    setPreview(null);
    try {
      setPreview(await calls.get<Preview>(account.id, "preview"));
    } catch (e) {
      setError(calls.errorText(e));
    }
  };
  useEffect(() => { void load(); }, [account.id]);

  const submit = async () => {
    if (!preview) return;
    setBusy(true);
    setError("");
    try {
      const outcome = deleteOutcome(await calls.send(account.id, "delete-data", { confirm_label: typed, plan_hash: preview.plan_hash }), account.label);
      if (outcome.done) {
        onDone(outcome.message);
      } else {
        // The pages edited after the preview are still there: stay open on a fresh preview of them.
        setError(outcome.message);
        void load();
      }
    } catch (e) {
      const changed = calls.codeOf(e) === "conflict";
      setError(changed ? "The account's data changed since the preview. Review the new counts." : calls.errorText(e));
      if (changed) void load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title={`Delete everything from ${account.label}?`} onClose={onClose}>
      {lead && <p className="dialog-text">{lead}</p>}
      {preview === null ? (error ? null : <Skeleton label="Counting what would be deleted" />) : (
        <>
          <p className="dialog-text">
            {preview.pages === 0 ? "Nothing this account brought in is left in the brain." : `This cannot be undone. From ${kind} it removes:`}
          </p>
          <dl className="kv preview-counts">
            <dt>Pages</dt><dd className="num">{plural(preview.pages, "page", "pages")}</dd>
            <dt>Chunks and vectors</dt><dd className="num">{fmtInt(preview.chunks)}</dd>
            <dt>Facts</dt><dd className="num">{fmtInt(preview.facts)}</dd>
            <dt>Timeline events</dt><dd className="num">{fmtInt(preview.timeline_events)}</dd>
          </dl>
          <NameConfirm label={account.label} value={typed} onChange={setTyped} />
        </>
      )}
      {error && <p className="error-text dialog-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary" onClick={onClose}>{preview?.pages === 0 ? "Close" : "Cancel"}</button>
        {preview !== null && preview.pages > 0 && (
          <button type="button" className="btn btn-danger" disabled={busy || !confirmMatches(typed, account.label)} onClick={() => void submit()}>
            {busy ? "Deleting…" : `Delete ${plural(preview.pages, "page", "pages")}`}
          </button>
        )}
      </div>
    </Dialog>
  );
}
