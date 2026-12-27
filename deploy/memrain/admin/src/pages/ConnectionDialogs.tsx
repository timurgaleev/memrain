import { useId, useState } from "react";
import { automationApi } from "../api-automation.ts";
import { Dialog } from "../components/Dialog.tsx";
import { Section } from "../components/Tile.tsx";
import { useAsync } from "../hooks.ts";
import { fmtInt } from "../lib/format.ts";
import { confirmMatches, plural } from "../lib/accounts.ts";
import { disconnectConsentNote, providerLabel, type ConnectorAccountView } from "../lib/automation.ts";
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
          ? `${providerLabel(account.provider)} did not confirm the revoke, so the credential is kept for another Disconnect. Its pages can still be deleted.`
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
        ? `${providerLabel(account.provider)} did not confirm the revoke. The credential is kept so Disconnect can be tried again; sync is off.`
        : consent
          ? `${account.account_label} is disconnected and Memrain deleted its access. Its pages stay in the brain. ${consent}`
          : `${account.account_label} is disconnected. Its pages stay in the brain.`);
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
          Memrain revokes its access at {providerLabel(account.provider)}, forgets the credential and stops syncing. Pages it
          already brought in stay searchable.
        </p>
      )}
      <p className="hint">To pause for a while instead, close this and use Turn sync off: reconnecting means consenting again.</p>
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

/**
 * The first look at a contacts account: how many people its first sync adds
 * and links, and the button that starts it. The server counts again on the
 * click and refuses when the address book changed since, so the numbers shown
 * are the ones agreed to.
 */
export function ContactsDialog({ account, onClose, onDone }: { account: ConnectorAccountView; onClose: () => void; onDone: (message: string) => void }) {
  const look = useAsync(() => automationApi.contacts(account.id), [account.id]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const start = async (planHash: string, revision: string) => {
    setBusy(true);
    setError("");
    try {
      await automationApi.confirmContacts(account.id, planHash, revision);
      onDone(`Contacts of ${account.account_label} start syncing.`);
    } catch (e) {
      setError(actionError(e));
      setBusy(false);
      look.reload();
    }
  };
  return (
    <Dialog onClose={onClose} title={`Contacts of ${account.account_label}`}>
      <Section state={look}>
        {({ preview: p, revision }) => {
          const unread = p.incomplete || p.failed > 0;
          return (
            <>
              <p className="dialog-text">Nothing is saved yet. This is what the first sync does. Only you can read these contacts.</p>
              <dl className="kv preview-counts">
                <dt>Contacts found</dt><dd className="num">{fmtInt(p.contacts)}</dd>
                <dt>New pages</dt><dd className="num">{fmtInt(p.would_create)}</dd>
                {p.would_update > 0 && <><dt>Pages updated</dt><dd className="num">{fmtInt(p.would_update)}</dd></>}
                <dt>Linked to people you already have</dt><dd className="num">{fmtInt(p.would_link)}</dd>
                {p.ambiguous > 0 && <><dt>Not linked: two or more people share the email or phone</dt><dd className="num">{fmtInt(p.ambiguous)}</dd></>}
              </dl>
              {(p.truncated || unread) && (
                <div className="warning-bar" role="status">
                  {p.truncated ? "This address book is too long to check in one go, so it cannot be synced." : `${p.failed > 0 ? plural(p.failed, "contact", "contacts") : "Some contacts"} could not be read, so the sync cannot start. Try again later.`}
                </div>
              )}
              {error && <p className="error-text" role="alert">{error}</p>}
              <div className="dialog-actions">
                <button type="button" className="btn btn-secondary" onClick={onClose}>Not now</button>
                <button type="button" className="btn btn-primary" disabled={busy || p.truncated || unread} onClick={() => void start(p.plan_hash, revision)}>
                  {busy ? "Starting…" : "Start syncing contacts"}
                </button>
              </div>
            </>
          );
        }}
      </Section>
    </Dialog>
  );
}
