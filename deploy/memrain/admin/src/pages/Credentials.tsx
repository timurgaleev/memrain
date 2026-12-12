import { useState, useEffect } from "react";
import { api } from "../api";
import { withReauth } from "../lib/passkey-ceremony.ts";
import { ClientMembers } from "./ClientMembers";
import { ClientGrantEditor } from "../components/ClientGrant.tsx";
import { Dialog } from "../components/Dialog.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { CredentialReads } from "../components/CollectionChange.tsx";
import { copyText } from "../lib/clipboard.ts";

// Credentials section of the Agents page: the unified view over OAuth
// clients + legacy API keys (personal access tokens), with per-credential
// usage, PAT mint/revoke, OAuth client register/revoke, and the per-client
// token TTL override. Minted secrets are shown ONCE — only hashes persist.

interface CredentialUsage {
  requests_today: number;
  total_requests: number;
  last_used_at: string | null;
}

interface CredentialRow {
  auth_type: "oauth" | "api_key";
  id: string;
  name: string;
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

export function CredentialsSection({ setError }: { setError: (s: string) => void }) {
  const [rows, setRows] = useState<CredentialRow[]>([]);
  const [modal, setModal] = useState<null | "api-key" | "client">(null);
  const [members, setMembers] = useState<CredentialRow | null>(null);
  const [grantFor, setGrantFor] = useState<CredentialRow | null>(null);
  const [tokenGrant, setTokenGrant] = useState<CredentialRow | null>(null);
  const [managing, setManaging] = useState<string | null>(null);

  const load = () =>
    api.agents()
      .then((r: { agents: CredentialRow[] }) => setRows(r.agents))
      .catch((e) => setError(String((e as Error).message ?? e)));

  useEffect(() => { load(); }, []);

  const revoke = async (row: CredentialRow) => {
    const what = row.auth_type === "oauth" ? `app "${row.name}" and sign every session out of it` : `API key "${row.name}"`;
    if (!confirm(`Revoke ${what}? It stops working at once.`)) return;
    try {
      if (row.auth_type === "oauth") await api.revokeClient(row.id);
      else await api.revokeApiKey(row.name);
      await load();
    } catch (e) {
      setError(String((e as Error).message ?? e));
    }
  };

  const setTtl = async (row: CredentialRow) => {
    const raw = prompt(
      `Token TTL in seconds for "${row.name}" (empty or 0 = server default):`,
      row.token_ttl != null ? String(row.token_ttl) : "",
    );
    if (raw === null) return;
    const trimmed = raw.trim();
    try {
      await withReauth(() => api.updateClientTtl(row.id, trimmed === "" || trimmed === "0" ? null : Number(trimmed)));
      await load();
    } catch (e) {
      setError(String((e as Error).message ?? e));
    }
  };

  const setRedirects = async (row: CredentialRow) => {
    const raw = prompt(
      `Redirect URIs for "${row.name}" (comma-separated; https, or http on localhost). The secret is kept.`,
      (row.redirect_uris ?? []).join(", "),
    );
    if (raw === null) return;
    const uris = raw.split(",").map((s) => s.trim()).filter(Boolean);
    if (uris.length === 0) return;
    try {
      await withReauth(() => api.setRedirectUris(row.id, uris, row.grant_revision ?? undefined));
      await load();
    } catch (e) {
      const msg = String((e as Error).message ?? e);
      setError(msg === "grant_conflict" ? `"${row.name}" changed since this page loaded; reload and try again.` : msg);
    }
  };

  return (
    <>
      <h2 className="page-title" style={{ fontSize: 18, marginTop: 28 }}>
        Credentials{" "}
        <InfoTip label="Credentials">
          Each row is one way into your brain: an app that signs in (OAuth client, such as ChatGPT or Claude) or a key you created
          (API key). Click Permissions to choose what it can see, under “What this chat can see”. Revoke cuts it off at once.
        </InfoTip>
      </h2>
      <div className="filter-bar">
        <button className="btn btn-primary" onClick={() => setModal("client")}>Add an app</button>
        <button className="btn btn-secondary" onClick={() => setModal("api-key")}>Create a key</button>
      </div>

      {rows.length === 0 ? (
        <div className="feed-empty">No apps or keys yet. Apps like ChatGPT and Claude appear here once they connect; or create a key.</div>
      ) : (
        <div className="table-wrap">
          <table className="stack-table">
            <thead>
              <tr><th>Name</th><th>Type</th><th>It may</th><th>Requests today</th><th>Last used</th><th><span className="sr-only">Actions</span></th></tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const key = `${r.auth_type}:${r.id}`;
                const active = r.status === "active";
                // Only an active credential has actions; a revoked one closes its panel.
                const open = managing === key && active;
                const signIn = r.auth_type === "oauth" && (r.grant_types ?? []).includes("authorization_code");
                return [
                  <tr key={key}>
                    <th scope="row">
                      <span className="mono" title={r.id}>{r.name}</span>
                      {!active && <span className="badge badge-off" style={{ marginLeft: 6 }}>{r.status}</span>}
                    </th>
                    <td data-label="Type">{r.auth_type === "oauth" ? "App sign-in" : "Key"}</td>
                    <td data-label="It may">{r.scope ? r.scope.split(/[\s,]+/).filter(Boolean).join(", ") : "nothing"}</td>
                    <td data-label="Requests today" className="num">{r.usage.requests_today}</td>
                    <td data-label="Last used">{r.usage.last_used_at ? r.usage.last_used_at.slice(0, 16).replace("T", " ") : "never"}</td>
                    <td className="row-actions">
                      {active && (
                        <button className="btn btn-secondary btn-sm" aria-label={`Permissions ${r.name}`}
                          onClick={() => (r.auth_type === "oauth" ? setGrantFor(r) : setTokenGrant(r))}>Permissions</button>
                      )}
                      {active && (
                        <button className="btn btn-secondary btn-sm" aria-expanded={open} aria-controls={open ? `cred-${key}` : undefined}
                          aria-label={`Manage ${r.name}`} onClick={() => setManaging(open ? null : key)}>Manage</button>
                      )}
                    </td>
                  </tr>,
                  open && (
                    <tr key={`${key}-manage`} className="group-edit-row">
                      <td colSpan={6} id={`cred-${key}`}>
                        <div className="member-manage">
                          <span className="muted small">
                            {r.usage.total_requests} requests in all
                            {r.auth_type === "oauth" && <> · a sign-in lasts {r.token_ttl != null ? `${r.token_ttl} seconds` : "the default time"}</>}
                          </span>
                          <div className="page-actions">
                            {r.auth_type === "oauth" && <button className="btn btn-secondary btn-sm" onClick={() => setTtl(r)}>Sign-in length</button>}
                            {signIn && (
                              <button className="btn btn-secondary btn-sm" title={(r.redirect_uris ?? []).join("\n") || "no redirect addresses"} onClick={() => setRedirects(r)}>
                                Redirect addresses
                              </button>
                            )}
                            {signIn && <button className="btn btn-secondary btn-sm" onClick={() => setMembers(r)}>Who signs in</button>}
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
      )}

      {modal === "api-key" && <MintApiKeyModal onClose={() => setModal(null)} onDone={load} setError={setError} />}
      {modal === "client" && <RegisterClientModal onClose={() => setModal(null)} onDone={load} setError={setError} />}
      {grantFor && (
        <ClientGrantEditor clientId={grantFor.id} onClose={() => setGrantFor(null)} onSaved={() => void load()} />
      )}
      {tokenGrant && <TokenGrantView row={tokenGrant} onClose={() => setTokenGrant(null)} />}
      {members && (
        <ClientMembers
          clientId={members.id}
          clientName={members.name}
          tenantMode={members.tenant_mode}
          onClose={() => setMembers(null)}
          setError={setError}
        />
      )}
    </>
  );
}

function TokenGrantView({ row, onClose }: { row: CredentialRow; onClose: () => void }) {
  const list = (xs: string[] | null | undefined) => (xs && xs.length > 0 ? xs.join(", ") : "none");
  const refused = row.effective_error ? `not resolved: ${row.effective_error}` : null;
  const fields: [string, string][] = [
    ["Saves new notes into", row.source_id ?? "default"],
    ["Sources it reads (granted)", list(row.federated_read)],
    ["Also reads through its member and groups", refused ?? list(row.also_readable)],
    ["Belongs to", row.member_id ?? "no one"],
    ["It may", row.scope || "nothing"],
    ["Preset", row.profile ?? "none"],
    ["Tool set", row.tool_surface ?? "full"],
    ["Lowest trust it reads", row.min_trust ?? "none"],
    ["Daily budget (USD)", row.budget_usd_per_day == null ? "unlimited" : String(row.budget_usd_per_day)],
    ["Whose takes it sees", refused ?? (row.takes_holders_effective ? list(row.takes_holders_effective) : "everyone's")],
    ["Redirect addresses", "not used by keys"],
  ];
  return (
    <Dialog title={`Permissions: ${row.name}`} onClose={onClose}>
      <p style={{ fontSize: 12, marginTop: 0 }}>
        What this key may do. Only whoever runs the server changes these (<code>memrain auth permissions</code>); what it
        can see is chosen below.
      </p>
      <dl>
        {fields.map(([label, value]) => (
          <div key={label} style={{ marginBottom: 8 }}>
            <dt style={{ fontSize: 12 }}>{label}</dt>
            <dd className="mono" style={{ margin: 0 }}>{value}</dd>
          </div>
        ))}
      </dl>
      <CredentialReads kind="token" id={row.name} member={row.member_id ?? null} />
      <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 12 }}>
        <button className="btn btn-primary" onClick={onClose}>Close</button>
      </div>
    </Dialog>
  );
}

// One-time secret block: the only place the plaintext ever appears.
function SecretOnce({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    // A blocked clipboard leaves the text on screen to select by hand.
    if (await copyText(value)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
        <label>{label}</label>
        <button className="btn btn-secondary" style={{ fontSize: 12 }} onClick={copy}>{copied ? "Copied" : "Copy"}</button>
      </div>
      <pre className="mono" style={{ margin: 0, padding: 8, overflowX: "auto", fontSize: 12, whiteSpace: "pre-wrap", wordBreak: "break-all" }}>
        {value}
      </pre>
    </div>
  );
}

function MintApiKeyModal({ onClose, onDone, setError }: { onClose: () => void; onDone: () => void; setError: (s: string) => void }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [minted, setMinted] = useState<{ name: string; token: string } | null>(null);

  const submit = async () => {
    setBusy(true);
    try {
      const r = (await withReauth(() => api.mintApiKey(name.trim()))) as { name: string; token: string };
      setMinted(r);
      onDone();
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">Mint API key</div>
        {minted ? (
          <>
            <div style={{ marginBottom: 8, fontSize: 13 }}>
              Store the token now — only its hash persists.
            </div>
            <SecretOnce label={`Token — ${minted.name}`} value={minted.token} />
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button className="btn btn-primary" onClick={onClose}>Done</button>
            </div>
          </>
        ) : (
          <>
            <div style={{ marginBottom: 16 }}>
              <label>Key name</label>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-agent" />
            </div>
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
              <button className="btn btn-primary" disabled={busy || name.trim() === ""} onClick={submit}>
                {busy ? "Minting..." : "Mint"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function RegisterClientModal({ onClose, onDone, setError }: { onClose: () => void; onDone: () => void; setError: (s: string) => void }) {
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState("read");
  const [redirectUris, setRedirectUris] = useState("");
  const [ttl, setTtl] = useState("");
  const [source, setSource] = useState("");
  const [read, setRead] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ client_id: string; client_secret: string | null } | null>(null);

  const submit = async () => {
    setBusy(true);
    try {
      const uris = redirectUris.split(",").map((s) => s.trim()).filter(Boolean);
      const readIds = read.split(",").map((s) => s.trim()).filter(Boolean);
      const payload: Record<string, unknown> = { name: name.trim(), scopes: scopes.trim() };
      if (uris.length > 0) payload.redirect_uris = uris;
      if (ttl.trim() !== "") payload.token_ttl = Number(ttl.trim());
      if (source.trim() !== "") payload.source = source.trim();
      if (readIds.length > 0) payload.read = readIds;
      const r = (await withReauth(() => api.registerClient(payload))) as { client_id: string; client_secret: string | null };
      setResult(r);
      onDone();
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" style={{ maxWidth: 560 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">Register OAuth client</div>
        {result ? (
          <>
            <div style={{ marginBottom: 8, fontSize: 13 }}>
              {result.client_secret
                ? "Store the client secret now — it is not recoverable."
                : "Public client — no secret minted; PKCE authenticates."}
            </div>
            <SecretOnce label="Client ID" value={result.client_id} />
            {result.client_secret && <SecretOnce label="Client secret" value={result.client_secret} />}
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button className="btn btn-primary" onClick={onClose}>Done</button>
            </div>
          </>
        ) : (
          <>
            <div style={{ marginBottom: 12 }}>
              <label>Client name</label>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="claude-web" />
            </div>
            <div style={{ marginBottom: 12 }}>
              <label>Scopes (space-separated)</label>
              <input value={scopes} onChange={(e) => setScopes(e.target.value)} placeholder="read write" />
            </div>
            <div style={{ marginBottom: 12 }}>
              <label>Redirect URIs (comma-separated — makes it a browser client)</label>
              <input value={redirectUris} onChange={(e) => setRedirectUris(e.target.value)} placeholder="https://example.com/callback" />
            </div>
            <div style={{ marginBottom: 12 }}>
              <label>Token TTL seconds (optional — empty = server default)</label>
              <input value={ttl} onChange={(e) => setTtl(e.target.value)} placeholder="3600" />
            </div>
            <div style={{ marginBottom: 12 }}>
              <label>Write source id (optional — default tenant when empty)</label>
              <input value={source} onChange={(e) => setSource(e.target.value)} placeholder="acme" />
            </div>
            <div style={{ marginBottom: 16 }}>
              <label>Federated read ids (comma-separated, optional)</label>
              <input value={read} onChange={(e) => setRead(e.target.value)} placeholder="acme, shared" />
            </div>
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
              <button className="btn btn-primary" disabled={busy || name.trim() === ""} onClick={submit}>
                {busy ? "Registering..." : "Register"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
