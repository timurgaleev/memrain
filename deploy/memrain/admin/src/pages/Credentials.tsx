import { useId, useState, type ReactNode } from "react";
import { api } from "../api";
import { useAsync } from "../hooks.ts";
import { sourceName } from "../lib/collections.ts";
import { withReauth } from "../lib/passkey-ceremony.ts";
import { errorSentence } from "../lib/error-text.ts";
import { fmtAgo } from "../lib/format.ts";
import { ClientMembers } from "./ClientMembers";
import { ClientGrantEditor, toolSetWords, writerWords } from "../components/ClientGrant.tsx";
import { CallerAddressesDialog } from "../components/CallerAddresses.tsx";
import { Dialog } from "../components/Dialog.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { CredentialReads } from "../components/CollectionChange.tsx";
import { AddAppDialog, addressList, CreateKeyDialog, lengthWords, SignInLength, type SourceChoice } from "../components/AddCredential.tsx";
import { useConfirm } from "../components/Confirm.tsx";
import { useListFilter } from "../components/ListFilter.tsx";
import { Section } from "../components/Tile.tsx";
import { tellApart } from "../lib/labels.ts";

// The list on the Apps page: OAuth clients and API keys together, with use, key mint/revoke, OAuth client register/revoke, and
// the per-client token TTL override. Minted secrets are shown ONCE — only hashes persist.

interface CredentialUsage {
  requests_today: number;
  total_requests: number;
  last_used_at: string | null;
}

interface CredentialRow {
  auth_type: "oauth" | "api_key";
  id: string;
  /** What a key is called in the log; `display_name` is what its person called it. */
  name: string;
  display_name?: string | null;
  grant_types: string[] | null;
  scope: string | null;
  token_ttl: number | null;
  source_id: string | null;
  federated_read: string[] | null;
  redirect_uris: string[] | null;
  tenant_mode: string | null;
  grant_revision: number | null;
  status: string;
  created_at: string;
  usage: CredentialUsage;
  // Set on api_key rows only: a token's grant, which is read-only here.
  member_id?: string | null;
  profile?: string | null;
  tool_surface?: string;
  min_trust?: string | null;
  budget_usd_per_day?: number | null;
  takes_holders?: string[] | null;
  also_readable?: string[] | null;
  takes_holders_effective?: string[] | null;
  effective_error?: string | null;
}

/** What a credential may do, in the words the forms use. */
export function accessWords(scope: string | null): string {
  const has = new Set((scope ?? "").split(/[\s,]+/).filter(Boolean));
  if (has.size === 0) return "Nothing";
  if (has.has("admin")) return "Read, save and change settings";
  if (has.has("read") && has.has("write")) return "Read and save";
  if (has.size === 1 && has.has("read")) return "Only read";
  if (has.size === 1 && has.has("write")) return "Only save";
  return [...has].join(", ");
}

const called = (r: CredentialRow) => r.display_name ?? r.name;
/** `called`, told apart among the ones still working; a revoked one says so beside its name. */
const calledIn = (rows: readonly CredentialRow[]) => {
  // A key with a name of its own is told apart by the one the log and the lists of readers use.
  const apart = tellApart(rows.filter((r) => r.status === "active"), called, (r, length) => (r.auth_type === "api_key" && called(r) !== r.name ? r.name : r.id.slice(-length)));
  return (r: CredentialRow) => (r.status === "active" ? apart(r) : called(r));
};
const when = (iso: string | null) => (iso ? fmtAgo(iso, Date.now()) : "Never");

export function CredentialsSection() {
  const list = useAsync<{ agents: CredentialRow[]; sources?: SourceChoice[] }>(() => api.agents(), []);
  const [modal, setModal] = useState<null | "api-key" | "client">(null);
  const [editing, setEditing] = useState<{ row: CredentialRow; what: "name" | "used" | "length" | "addresses" | "people" | "permissions" } | null>(null);
  const [managing, setManaging] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [said, setSaid] = useState("");
  const [confirmUi, ask] = useConfirm();
  // Revoked rows are history: the working ones come first.
  const rows = [...(list.data?.agents ?? [])].sort((a, b) => Number(b.status === "active") - Number(a.status === "active"));
  const nameOf = calledIn(rows);
  const { shown, search, more } = useListFilter(rows, "Find an app or key", (r) => `${called(r)} ${r.name} ${r.id}`);
  const close = () => setEditing(null);
  const row = editing?.row;

  const revoke = async (r: CredentialRow) => {
    const app = r.auth_type === "oauth";
    if (!await ask({
      title: `Revoke ${nameOf(r)}?`,
      body: app
        ? "The app stops working at once and its sign-in ends. This cannot be undone; you can add the app again."
        : "Anything that uses this key stops working at once. This cannot be undone; you can create a new key.",
      action: "Revoke",
      danger: true,
    })) return;
    setError("");
    setSaid("");
    try {
      if (app) await api.revokeClient(r.id);
      else await api.revokeApiKey(r.name, r.id);
    } catch (e) {
      setError(`${nameOf(r)} was not revoked. ${errorSentence(e)}`);
    }
    // After a refusal too: the list may be an old one.
    list.reload();
  };

  const signOut = async (r: CredentialRow) => {
    if (!await ask({
      title: `Sign everyone out of ${nameOf(r)}?`,
      body: `Everyone signed in through it is signed out at once, on every device. The app stays with its permissions, and people can sign in again${r.tenant_mode === "enrollment" ? ", each with a new code from you" : ""}.`,
      action: "Sign everyone out",
      danger: true,
    })) return;
    setError("");
    setSaid("");
    try {
      await api.signOutClient(r.id);
      setSaid(`Everyone is signed out of ${nameOf(r)}.`);
    } catch (e) {
      setError(`It is not certain that everyone is signed out of ${nameOf(r)}. ${errorSentence(e)} Try again.`);
    }
    list.reload();
  };

  return (
    <>
      {confirmUi}
      <div className="filter-bar">
        <button className="btn btn-primary" onClick={() => setModal("client")}>Add an app</button>
        <button className="btn btn-secondary" onClick={() => setModal("api-key")}>Create a key</button>
      </div>

      {error && <p className="error-text" role="alert">{error}</p>}
      {said && <p role="status">{said}</p>}
      <Section state={list} isEmpty={(d) => d.agents.length === 0}
        emptyText="Nothing is connected yet. Add an app for Claude or ChatGPT, or create a key for a tool such as Cursor.">
        {() => (<>
        {search}
        <div className="table-wrap">
          <table className="stack-table">
            <thead>
              <tr><th>Name</th><th>Type</th><th>It may</th><th>Requests today</th><th>Last used</th><th><span className="sr-only">Actions</span></th></tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const key = `${r.auth_type}:${r.id}`;
                const active = r.status === "active";
                // Only an active credential has actions; a revoked one closes its panel.
                const open = managing === key && active;
                const signIn = r.auth_type === "oauth" && (r.grant_types ?? []).includes("authorization_code");
                return [
                  <tr key={key}>
                    <th scope="row">
                      <span title={r.auth_type === "oauth" ? r.id : r.name}>{nameOf(r)}</span>
                      {!active && <span className="badge badge-off ml-2">Revoked</span>}
                    </th>
                    <td data-label="Type">{r.auth_type === "oauth" ? "App sign-in" : "Key"}</td>
                    <td data-label="It may">{accessWords(r.scope)}</td>
                    <td data-label="Requests today" className="num">{r.usage.requests_today}</td>
                    <td data-label="Last used"><span title={r.usage.last_used_at ?? undefined}>{when(r.usage.last_used_at)}</span></td>
                    <td className="row-actions">
                      {active && (
                        <button className="btn btn-secondary btn-sm" aria-label={`Permissions ${nameOf(r)}`}
                          onClick={() => setEditing({ row: r, what: "permissions" })}>Permissions</button>
                      )}
                      {active && (
                        <button className="btn btn-secondary btn-sm" aria-expanded={open} aria-controls={open ? `cred-${key}` : undefined}
                          aria-label={`Manage ${nameOf(r)}`} onClick={() => setManaging(open ? null : key)}>Manage</button>
                      )}
                    </td>
                  </tr>,
                  open && (
                    <tr key={`${key}-manage`} className="group-edit-row">
                      <td colSpan={6} id={`cred-${key}`}>
                        <div className="member-manage">
                          <span className="muted small">
                            added {when(r.created_at)} · {r.usage.total_requests} requests in all
                            {r.auth_type === "oauth" && <> · a sign-in lasts {lengthWords(r.token_ttl)}</>}
                          </span>
                          <div className="page-actions">
                            <button className="btn btn-secondary btn-sm" onClick={() => setEditing({ row: r, what: "name" })}>Rename</button>
                            <button className="btn btn-secondary btn-sm" onClick={() => setEditing({ row: r, what: "used" })}>Where it is used</button>
                            {r.auth_type === "oauth" && <button className="btn btn-secondary btn-sm" onClick={() => setEditing({ row: r, what: "length" })}>Sign-in length</button>}
                            {signIn && (
                              <button className="btn btn-secondary btn-sm" onClick={() => setEditing({ row: r, what: "addresses" })}>
                                Sign-in addresses
                              </button>
                            )}
                            {signIn && r.tenant_mode === "enrollment" && <button className="btn btn-secondary btn-sm" onClick={() => setEditing({ row: r, what: "people" })}>Who signs in</button>}
                            {signIn && <button className="btn btn-danger btn-sm" onClick={() => signOut(r)}>Sign everyone out</button>}
                            <button className="btn btn-danger btn-sm" onClick={() => revoke(r)}>Revoke</button>
                          </div>
                        </div>
                      </td>
                    </tr>
                  ),
                ];
              })}
            </tbody>
          </table>
        </div>
        {more}
        </>)}
      </Section>

      {modal === "api-key" && <CreateKeyDialog onClose={() => setModal(null)} onDone={list.reload} />}
      {modal === "client" && <AddAppDialog sources={list.data?.sources ?? []} onClose={() => setModal(null)} onDone={list.reload} />}
      {row && editing.what === "permissions" && (row.auth_type === "oauth"
        ? <ClientGrantEditor clientId={row.id} title={nameOf(row)} onClose={close} onSaved={list.reload} />
        : <TokenGrantView row={row} title={nameOf(row)} onClose={close} />)}
      {row && editing.what === "name" && <NameDialog row={row} title={nameOf(row)} onClose={close} onSaved={list.reload} />}
      {row && editing.what === "used" && (
        <CallerAddressesDialog title={nameOf(row)} load={() => api.callerAddresses(row.auth_type === "oauth" ? row.id : row.name)} onClose={close} />
      )}
      {row && editing.what === "length" && <LengthDialog row={row} title={nameOf(row)} onClose={close} onSaved={list.reload} />}
      {row && editing.what === "addresses" && <AddressesDialog row={row} title={nameOf(row)} onClose={close} onSaved={list.reload} />}
      {row && editing.what === "people" && (
        <ClientMembers clientId={row.id} clientName={nameOf(row)} tenantMode={row.tenant_mode} sources={list.data?.sources ?? []} onClose={close} />
      )}
    </>
  );
}

/** One change to an app: its fields, the error in place, and Save closing it. */
function EditDialog({ title, children, ready = true, save, onClose, onSaved }: {
  title: string;
  children: ReactNode;
  ready?: boolean;
  save: () => Promise<unknown>;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      await withReauth(save);
      onSaved();
      onClose();
    } catch (e) {
      setError(errorSentence(e));
      setBusy(false);
    }
  };
  return (
    <Dialog title={title} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        {children}
        {error && <p className="error-text dialog-error" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy || !ready}>{busy ? "Saving…" : "Save"}</button>
        </div>
      </form>
    </Dialog>
  );
}

interface EditProps { row: CredentialRow; title: string; onClose: () => void; onSaved: () => void }

function NameDialog({ row, title, onClose, onSaved }: EditProps) {
  const id = useId();
  const [name, setName] = useState(called(row));
  const save = () => (row.auth_type === "oauth" ? api.renameClient(row.id, name.trim(), row.name) : api.renameApiKey(row.name, row.id, name.trim()));
  return (
    <EditDialog title={`Rename ${title}`} ready={name.trim() !== ""} save={save} onClose={onClose} onSaved={onSaved}>
      <div className="field field-wide">
        <label className="field-label" htmlFor={id}>Name</label>
        <input id={id} value={name} maxLength={100} autoComplete="off" onChange={(e) => setName(e.target.value)} />
      </div>
      <p className="hint">Only the name changes. {row.auth_type === "oauth" ? "The app" : "Whatever uses the key"} stays connected and keeps its permissions.</p>
    </EditDialog>
  );
}

function LengthDialog({ row, title, onClose, onSaved }: EditProps) {
  const [ttl, setTtl] = useState(row.token_ttl);
  return (
    <EditDialog title={`Sign-in length: ${title}`} save={() => api.updateClientTtl(row.id, ttl)} onClose={onClose} onSaved={onSaved}>
      <SignInLength value={ttl} onChange={setTtl} />
    </EditDialog>
  );
}

function AddressesDialog({ row, title, onClose, onSaved }: EditProps) {
  const id = useId();
  const [text, setText] = useState((row.redirect_uris ?? []).join("\n"));
  const uris = addressList(text);
  return (
    <EditDialog title={`Sign-in addresses: ${title}`} ready={uris.length > 0}
      save={() => api.setRedirectUris(row.id, uris, row.grant_revision ?? undefined)} onClose={onClose} onSaved={onSaved}>
      <div className="field field-wide">
        <label className="field-label" htmlFor={id}>Where the app returns after a sign-in, one address per line</label>
        <textarea id={id} rows={4} className="mono" value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
      </div>
      <p className="hint">Copy each address exactly as the app shows it. The app keeps its client ID and secret.</p>
    </EditDialog>
  );
}

function TokenGrantView({ row, title, onClose }: { row: CredentialRow; title: string; onClose: () => void }) {
  const list = (xs: string[] | null | undefined) => (xs && xs.length > 0 ? xs.join(", ") : "none");
  const refused = row.effective_error ? `not resolved: ${row.effective_error}` : null;
  const fields: [string, string][] = [
    ["Saves new notes into", sourceName(row.source_id ?? "default")],
    ["Sources it reads (granted)", list(row.federated_read?.map(sourceName))],
    // Only a key from a server that once held more than one person has these two.
    ...(row.member_id ? [["Belongs to", row.member_id], ["Also reads through the person it belongs to", refused ?? list(row.also_readable?.map(sourceName))]] as [string, string][] : []),
    ["What it may do", accessWords(row.scope)],
    ...(row.profile ? [["Preset", row.profile] as [string, string]] : []),
    ["Tool set", toolSetWords(row.tool_surface ?? null) ?? ""],
    ["Reads text written by", writerWords(row.min_trust ?? null) ?? ""],
    ["Daily limit (USD)", row.budget_usd_per_day == null ? "unlimited" : Number(row.budget_usd_per_day) === 0 ? "0 (paid calls off)" : String(row.budget_usd_per_day)],
    ["Whose opinions it sees", refused ?? (row.takes_holders_effective ? list(row.takes_holders_effective) : "all")],
  ];
  return (
    <Dialog title={`Permissions: ${title}`} onClose={onClose}>
      <p className="text-xs mt-0">
        What it can see is chosen below. The rest is set on the server.{" "}
        <InfoTip label="Permissions of a key">You can change these on the server.</InfoTip>
      </p>
      <dl>
        {fields.map(([label, value]) => (
          <div key={label} className="mb-2">
            <dt className="text-xs">{label}</dt>
            <dd className="mono m-0">{value}</dd>
          </div>
        ))}
      </dl>
      <CredentialReads kind="token" id={row.name} member={row.member_id ?? null} />
      <div className="row-end mt-3">
        <button className="btn btn-primary" onClick={onClose}>Close</button>
      </div>
    </Dialog>
  );
}
