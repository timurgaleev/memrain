import { useState } from "react";
import { useAsync } from "../../hooks.ts";
import { plural } from "../../lib/accounts.ts";
import type { ContactsLook } from "../../lib/automation.ts";
import { fmtInt } from "../../lib/format.ts";
import { Dialog } from "../Dialog.tsx";
import { Section } from "../Tile.tsx";

/**
 * The first look at a contacts account: how many people its first sync adds
 * and links, and the button that starts it. The server counts again on the
 * click and refuses when the address book changed since, so the numbers shown
 * are the ones agreed to.
 */
export function ContactsDialog({ label, look: read, start: begin, errorText, onClose, onDone }: {
  /** The account's address. */
  label: string;
  look: () => Promise<{ preview: ContactsLook; revision: string }>;
  start: (planHash: string, revision: string) => Promise<unknown>;
  errorText: (e: unknown) => string;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const look = useAsync(read, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const start = async (planHash: string, revision: string) => {
    setBusy(true);
    setError("");
    try {
      await begin(planHash, revision);
      onDone(`Contacts of ${label} start syncing.`);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
      look.reload();
    }
  };
  return (
    <Dialog onClose={onClose} title={`Contacts of ${label}`}>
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
