import { useId, useState } from "react";
import { automationApi } from "../api-automation.ts";
import { Dialog } from "../components/Dialog.tsx";
import { confirmMatches } from "../lib/accounts.ts";
import { disconnectConsentNote, providerLabel, type ConnectorAccountView } from "../lib/automation.ts";
import { ContactsDialog as SharedContactsDialog } from "../components/account/ContactsDialog.tsx";
import { DeleteDataDialog } from "../components/account/DeleteDataDialog.tsx";
import { NameConfirm } from "../components/account/NameConfirm.tsx";
import { actionError, kindOf, OWNER_CALLS, picked } from "./connection-actions.ts";

/**
 * Disconnect: revoke upstream, drop the credential, keep the pages. With the
 * box ticked, the dialog goes on to the preview-then-delete step. A provider
 * that gives the app no way to revoke (Microsoft) keeps the consent until the
 * owner removes it there, and the dialog says where.
 */
export function DisconnectDialog({ account, canRevoke, onClose, onDone, onChanged }: {
  account: ConnectorAccountView;
  /** Whether the provider lets Memrain withdraw the grant itself. */
  canRevoke: boolean;
  onClose: () => void;
  onDone: (message: string) => void;
  /** The account changed underneath the page (it is disconnected now). */
  onChanged: () => void;
}) {
  const [typed, setTyped] = useState("");
  const [thenDelete, setThenDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [next, setNext] = useState<{ kept: boolean } | null>(null);
  const deleteId = useId();
  const consent = disconnectConsentNote(account.provider, canRevoke);

  if (next) {
    return (
      <DeleteDataDialog
        account={picked(account)}
        kind={kindOf(account)}
        calls={OWNER_CALLS}
        initialName={typed}
        lead={next.kept
          ? `${providerLabel(account.provider)} did not confirm that access ended, so the access is kept for another Disconnect. Its pages can still be deleted.`
          : consent ? `${account.account_label} is disconnected and Memrain deleted its access. ${consent}` : `${account.account_label} is disconnected.`}
        onClose={onClose}
        onDone={onDone}
      />
    );
  }

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const r = await automationApi.disconnect(account.id, typed);
      if (thenDelete) {
        onChanged();
        setNext({ kept: r.credential_kept });
        return;
      }
      onDone(r.credential_kept
        ? `${providerLabel(account.provider)} did not confirm that access ended. The access is kept so Disconnect can be tried again; sync is off.`
        : consent
          ? `${account.account_label} is disconnected and Memrain deleted its access. Its pages stay in Memrain. ${consent}`
          : `${account.account_label} is disconnected. Its pages stay in Memrain.`);
    } catch (e) {
      setError(actionError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title={`Disconnect ${account.account_label}?`} onClose={onClose}>
      {consent ? (
        <>
          <p className="dialog-text">
            Memrain deletes its stored access to {providerLabel(account.provider)} and stops syncing. Pages it already brought in
            stay searchable.
          </p>
          <p className="dialog-text">{consent}</p>
        </>
      ) : (
        <p className="dialog-text">
          Memrain ends its access at {providerLabel(account.provider)}, forgets it and stops syncing. Pages it
          already brought in stay searchable.
        </p>
      )}
      <p className="hint">To pause for a while instead, close this and use Turn sync off: reconnecting means giving permission again.</p>
      <NameConfirm label={account.account_label} value={typed} onChange={setTyped} />
      <label className="checkbox-label" htmlFor={deleteId}>
        <input id={deleteId} type="checkbox" checked={thenDelete} onChange={(e) => setThenDelete(e.target.checked)} />
        Then delete everything it brought in (you see what first)
      </label>
      {error && <p className="error-text dialog-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
        <button className="btn btn-danger" disabled={busy || !confirmMatches(typed, account.account_label)} onClick={submit}>
          {busy ? "Disconnecting…" : "Disconnect"}
        </button>
      </div>
    </Dialog>
  );
}

/** The first look at a contacts account, with the owner's calls (components/account/ContactsDialog.tsx). */
export function ContactsDialog({ account, onClose, onDone }: { account: ConnectorAccountView; onClose: () => void; onDone: (message: string) => void }) {
  return (
    <SharedContactsDialog label={account.account_label} look={() => automationApi.contacts(account.id)}
      start={(planHash, revision) => automationApi.confirmContacts(account.id, planHash, revision)} errorText={actionError} onClose={onClose} onDone={onDone} />
  );
}
