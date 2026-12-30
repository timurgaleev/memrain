import { useId, useState } from "react";
import { api } from "../api";
import { useAsync } from "../hooks.ts";
import { errorSentence } from "../lib/error-text.ts";
import { fmtAgo, fmtTime } from "../lib/format.ts";
import { withReauth } from "../lib/passkey-ceremony.ts";
import type { SourceChoice } from "../components/AddCredential.tsx";
import { useConfirm } from "../components/Confirm.tsx";
import { CopyField } from "../components/CopyField.tsx";
import { Dialog } from "../components/Dialog.tsx";
import { useListFilter } from "../components/ListFilter.tsx";
import { Section } from "../components/Tile.tsx";

// The people who sign in to one app with a one-time code: who used theirs,
// whose is still open, a new code for a new or returning person, and cutting
// someone off, which also ends their open sign-ins. A code is shown once.

interface Member {
  id: string;
  label: string | null;
  person: string | null;
  source_id: string;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
  replaces_id: string | null;
  last_token_at: string | null;
}

interface Issued {
  code: string;
  expires_at: string;
  replaces: string | null;
}

function state(m: Member): string {
  if (m.revoked_at) return m.used_at ? "Cut off" : "Code cancelled";
  if (m.used_at) return "Signed in";
  if (new Date(m.expires_at).getTime() < Date.now()) return "Code ran out";
  return "Waiting for them to use the code";
}

export function ClientMembers({ clientId, clientName, tenantMode, sources, onClose }: {
  clientId: string;
  clientName: string;
  tenantMode: string | null;
  sources: readonly SourceChoice[];
  onClose: () => void;
}) {
  const id = useId();
  const list = useAsync<{ enrollments: Member[] }>(() => api.enrollments(clientId), [clientId]);
  const [issued, setIssued] = useState<Issued | null>(null);
  const [source, setSource] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmUi, ask] = useConfirm();
  const sourceName = (s: string) => sources.find((x) => x.id === s)?.name ?? s;
  const who = (m: Member) => m.label ?? m.person ?? m.id;
  const { shown, search, more } = useListFilter(list.data?.enrollments ?? [], "Find a person", (m) => `${who(m)} ${sourceName(m.source_id)}`);

  const run = async (change: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await change();
      list.reload();
    } catch (e) {
      setError(errorSentence(e));
    } finally {
      setBusy(false);
    }
  };
  const issue = (payload: Record<string, unknown>) => run(async () => {
    setIssued((await withReauth(() => api.issueEnrollment(payload))) as Issued);
    setLabel("");
  });
  const revoke = async (m: Member) => {
    if (!await ask(m.used_at
      ? { title: `Cut off ${who(m)}?`, body: "They are signed out of this app at once. You can give them a new code later.", action: "Cut off", danger: true }
      : { title: `Cancel the code for ${who(m)}?`, body: "The code stops working. You can make a new one.", action: "Cancel the code", danger: true })) return;
    await run(() => (m.used_at ? api.revokeGrant(m.id) : api.revokeEnrollment(m.id)));
  };
  const replace = async (m: Member) => {
    if (!await ask({ title: `New code for ${who(m)}?`, body: "Their sign-in now keeps working until they use the new code.", action: "Make a code" })) return;
    await issue({ replaces: m.id });
  };

  return (
    <Dialog title={`Who signs in to ${clientName}`} onClose={onClose} wide keepOpen={issued !== null}>
      {confirmUi}
      {issued && (
        <div className="mb-4">
          <p className="dialog-text">
            Give this code to the person. It works once, until {fmtTime(issued.expires_at)}, and is shown only now.
            {issued.replaces
              ? " Their old sign-in ends when they use it."
              : " The app reads nothing until you choose it under Who can read what."}
          </p>
          <CopyField label="Sign-in code" value={issued.code} />
        </div>
      )}
      <Section state={list} isEmpty={(d) => d.enrollments.length === 0}
        emptyText={tenantMode === "enrollment"
          ? "No one yet. Make a code below and give it to the person."
          : "This app has one shared sign-in for everyone who uses it, so there is no list of people."}>
        {() => (<>
          {search}
          <div className="table-wrap">
            <table className="stack-table">
              <thead><tr><th>Person</th><th>Saves into</th><th>State</th><th>Last sign-in</th><th><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>
                {shown.map((m) => (
                  <tr key={m.id}>
                    <th scope="row" title={m.id}>{who(m)}</th>
                    <td data-label="Saves into">{sourceName(m.source_id)}</td>
                    <td data-label="State">{state(m)}</td>
                    <td data-label="Last sign-in">{m.last_token_at ? fmtAgo(m.last_token_at, Date.now()) : "Never"}</td>
                    <td className="row-actions">
                      {m.used_at && <button type="button" className="btn btn-secondary btn-sm" disabled={busy} aria-label={`New code for ${who(m)}`} onClick={() => void replace(m)}>New code</button>}
                      {!m.revoked_at && (
                        <button type="button" className="btn btn-danger btn-sm" disabled={busy} aria-label={`${m.used_at ? "Cut off" : "Cancel the code for"} ${who(m)}`} onClick={() => void revoke(m)}>
                          {m.used_at ? "Cut off" : "Cancel code"}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {more}
        </>)}
      </Section>

      {tenantMode === "enrollment" && (
        <form className="row row-bottom mt-4" onSubmit={(e) => {
          e.preventDefault();
          void issue({ client_id: clientId, source, ...(label.trim() ? { label: label.trim() } : {}) });
        }}>
          <div className="field field-wide">
            <label className="field-label" htmlFor={`${id}-label`}>Name of the person</label>
            <input id={`${id}-label`} value={label} autoComplete="off" onChange={(e) => setLabel(e.target.value)} />
          </div>
          <div className="field field-wide">
            <label className="field-label" htmlFor={`${id}-source`}>Saves notes into</label>
            <select id={`${id}-source`} value={source} onChange={(e) => setSource(e.target.value)}>
              <option value="">Choose a source</option>
              {sources.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
          <button type="submit" className="btn btn-primary" disabled={busy || source === ""}>{busy ? "Working…" : "Make a code"}</button>
        </form>
      )}
      {error && <p className="error-text dialog-error" role="alert">{error}</p>}
      <div className="dialog-actions"><button type="button" className="btn btn-secondary" onClick={onClose}>{issued ? "Done" : "Close"}</button></div>
    </Dialog>
  );
}
