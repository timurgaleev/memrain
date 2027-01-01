import { useEffect, useState } from "react";
import { ApiError, grantApi } from "../api";
import { withReauth } from "../lib/passkey-ceremony.ts";
import { errorSentence } from "../lib/error-text.ts";
import { Dialog } from "./Dialog.tsx";
import { InfoTip } from "./InfoTip.tsx";
import { CredentialReads } from "./CollectionChange.tsx";

// Grant editor for one OAuth client: edit, preview the server's plan, then
// apply exactly that plan. The server recomputes the plan from the same
// partial change, so the preview and the apply cannot drift apart unnoticed.

export interface ClientGrant {
  client_id: string;
  client_name: string;
  profile: string | null;
  revision: number;
  source_id: string | null;
  federated_read: string[];
  bound_slug_prefixes: string[] | null;
  tenant_mode: string;
  scopes: string[];
  tool_surface: string;
  tool_list: string;
  budget_usd_per_day: number | null;
  min_trust: string | null;
}
export interface GrantSource { id: string; name: string; federated: boolean }
interface GrantPreview {
  revision: number;
  plan_hash: string;
  before: ClientGrant;
  after: ClientGrant;
  changed: (keyof ClientGrant)[];
  widens: string[];
  revoked_unbound: { access_tokens: number; refresh_tokens: number; codes: number };
}
interface GrantDraft {
  source: string;
  reads: string[];
  prefixes: string;
  scopes: string[];
  surface: string;
  list: string;
  budget: string;
  floor: string;
}

// The same words as "Add an app": what an app may do, how many tools it is shown, and whose text it reads.
const SCOPES = [
  { id: "read", name: "Read", about: "answers from your notes" },
  { id: "write", name: "Save", about: "adds to your notes" },
  { id: "admin", name: "Change settings and read server health", about: "only for an app you fully trust" },
];
const SURFACES: Record<string, string> = { full: "All tools", starter: "Everyday tools", verbs: "Fewest tools" };
const TOOL_LISTS: Record<string, string> = { standard: "Most of them", everyday: "The everyday tools", short: "A short list" };
const WRITERS: Record<string, string> = {
  "": "Anyone",
  owner: "Only you",
  member: "You and people who sign in",
  agent: "You, people who sign in and apps",
  external: "Anyone, also mail and web pages",
};
export const toolSetWords = (surface: string | null) => SURFACES[surface ?? "full"] ?? surface;
export const writerWords = (floor: string | null) => WRITERS[floor ?? ""] ?? floor;
const scopeWords = (scope: string) => SCOPES.find((s) => s.id === scope)?.name ?? scope;
const split = (text: string) => text.split(/[\s,]+/).filter(Boolean);
const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));

function grantDraft(g: ClientGrant): GrantDraft {
  return {
    source: g.source_id ?? "default",
    reads: g.federated_read,
    prefixes: (g.bound_slug_prefixes ?? []).join("\n"),
    scopes: g.scopes,
    surface: g.tool_surface,
    list: g.tool_list,
    budget: g.budget_usd_per_day === null ? "unlimited" : String(g.budget_usd_per_day),
    floor: g.min_trust ?? "",
  };
}

/** The fields the draft changes, and only those: omitted means unchanged on the server. */
export function grantChange(g: ClientGrant, d: GrantDraft): Record<string, unknown> | string {
  const change: Record<string, unknown> = {};
  if (d.source !== (g.source_id ?? "default")) change.source = d.source;
  // A source change without a read set would reset reads to the new source.
  if (change.source !== undefined || !sameSet(d.reads, g.federated_read)) {
    if (d.reads.length === 0) return "Pick at least one readable source.";
    change.read = d.reads;
  }
  const prefixes = split(d.prefixes);
  if (!sameSet(prefixes, g.bound_slug_prefixes ?? [])) change.bound_slug_prefixes = prefixes.length > 0 ? prefixes : null;
  if (!sameSet(d.scopes, g.scopes)) {
    if (d.scopes.length === 0) return "Keep at least one of the things it may do.";
    change.scopes = d.scopes;
  }
  if (d.surface !== g.tool_surface) change.tool_surface = d.surface;
  if (d.list !== g.tool_list) change.tool_list = d.list;
  const budgetText = d.budget.trim().toLowerCase();
  const budget = budgetText === "" || budgetText === "unlimited" ? null : Number(budgetText);
  if (budget !== null && (!Number.isFinite(budget) || budget < 0)) return "The daily limit is an amount such as 2.50, or unlimited.";
  if (budget !== g.budget_usd_per_day) change.budget_usd_per_day = budget;
  const floor = d.floor === "" ? null : d.floor;
  if (floor !== g.min_trust) change.min_trust = floor;
  return change;
}

const LABELS: [keyof ClientGrant, string][] = [
  ["source_id", "Saves new notes into"],
  ["federated_read", "Sources it reads"],
  ["bound_slug_prefixes", "Only under these folders"],
  ["tenant_mode", "How people sign in"],
  ["scopes", "What it may do"],
  ["tool_surface", "Tool set"],
  ["tool_list", "Shown at the start"],
  ["budget_usd_per_day", "Daily limit (USD)"],
  ["min_trust", "Reads text written by"],
];

function show(key: keyof ClientGrant, value: unknown): string {
  if (key === "tool_surface") return toolSetWords(value as string | null) ?? "";
  if (key === "tool_list") return TOOL_LISTS[value as string] ?? String(value);
  if (key === "min_trust") return writerWords(value as string | null) ?? "";
  if (key === "scopes") return (value as string[]).map(scopeWords).join(", ") || "Nothing";
  if (key === "budget_usd_per_day" && value !== null && Number(value) === 0) return "0 (paid calls off)";
  if (value === null) {
    if (key === "budget_usd_per_day") return "unlimited";
    if (key === "bound_slug_prefixes") return "whole source";
    return "none";
  }
  if (Array.isArray(value)) return value.join(", ") || "(none)";
  return String(value);
}

function implications(p: GrantPreview): string[] {
  const out: string[] = [];
  const u = p.revoked_unbound;
  if (u.access_tokens + u.refresh_tokens + u.codes > 0) {
    out.push("Everyone who uses this app without an account of their own has to sign in again, because where it saves or how people sign in changes.");
  }
  if (p.changed.includes("scopes")) {
    out.push(p.widens.includes("scopes")
      ? "New permissions work after the app signs in again. Permissions you take away stop at its next call."
      : "Permissions you take away stop at its next call.");
  }
  if (p.changed.some((f) => f === "tool_surface" || f === "min_trust")) {
    out.push("The tool set and whose text it reads apply from its next call.");
  }
  if (p.changed.includes("tool_list")) {
    out.push("The app is shown the new list when it next connects. What it may use stays the same.");
  }
  if (p.changed.includes("budget_usd_per_day")) {
    out.push(p.after.tenant_mode === "enrollment"
      ? "The daily limit applies from the next paid call. A person with a limit of their own keeps it."
      : "The daily limit applies from the next paid call.");
  }
  if (p.changed.some((f) => f === "source_id" || f === "federated_read" || f === "bound_slug_prefixes")) {
    out.push(p.after.tenant_mode === "enrollment"
      ? "The sources and folders apply from its next call. A person who signed in with their own code keeps the sources that code gave them."
      : "The sources and folders apply from its next call.");
  }
  return out;
}

export function ClientGrantEditor({ clientId, title, onClose, onSaved }: { clientId: string; title: string; onClose: () => void; onSaved: () => void }) {
  const [grant, setGrant] = useState<ClientGrant>();
  const [sources, setSources] = useState<GrantSource[]>([]);
  const [draft, setDraft] = useState<GrantDraft>();
  const [preview, setPreview] = useState<GrantPreview>();
  const [error, setError] = useState("");
  const [stale, setStale] = useState<ClientGrant>();
  const [needsReload, setNeedsReload] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [collectionsMode, setCollectionsMode] = useState(false);

  const reload = async () => {
    setBusy(true);
    try {
      const r = await grantApi.clientGrant(clientId);
      setGrant(r.grant);
      setSources(r.sources);
      setDraft(grantDraft(r.grant));
      setPreview(undefined);
      setStale(undefined);
      setNeedsReload(false);
      setError("");
    } catch (e) {
      setError(errorSentence(e));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => { void reload(); }, [clientId]);

  const edit = (next: GrantDraft) => {
    setDraft(next);
    setPreview(undefined);
    setSaved(false);
  };

  const runPreview = async () => {
    if (!grant || !draft) return;
    const change = grantChange(grant, draft);
    if (typeof change === "string") return setError(change);
    setBusy(true);
    setError("");
    try {
      setPreview(await grantApi.preview<GrantPreview>({ client_id: clientId, ...change, expected_revision: grant.revision, dry_run: true }));
    } catch (e) {
      if (e instanceof ApiError && e.code === "grant_conflict" && e.body.current) {
        setStale(e.body.current as ClientGrant);
        setError("These permissions changed since you opened them.");
      } else {
        setError(e instanceof ApiError ? describe(e) : errorSentence(e));
      }
    } finally {
      setBusy(false);
    }
  };

  // Rebase the owner's edits on the grant that is current now.
  const keepEdits = () => {
    if (!stale) return;
    setGrant(stale);
    setStale(undefined);
    setError("");
  };

  const apply = async () => {
    if (!grant || !draft || !preview) return;
    const change = grantChange(grant, draft);
    if (typeof change === "string") return setError(change);
    setBusy(true);
    setError("");
    try {
      await withReauth(() => grantApi.apply({ client_id: clientId, ...change, expected_revision: preview.revision, plan_hash: preview.plan_hash }));
      onSaved();
      await reload();
      setSaved(true);
    } catch (e) {
      setPreview(undefined);
      if (e instanceof ApiError && e.status === 409) {
        setNeedsReload(true);
        setError("These permissions changed since the preview. Reload them and review again.");
      } else if (e instanceof TypeError || (e instanceof ApiError && e.status >= 500)) {
        // The request may have reached the server before the connection dropped.
        setNeedsReload(true);
        setError("The change may have gone through. Reload the permissions before editing again.");
      } else {
        setError(e instanceof ApiError ? describe(e) : errorSentence(e));
      }
    } finally {
      setBusy(false);
    }
  };

  const available = new Set(sources.map((s) => s.id));
  const locked = busy || needsReload || !draft;
  return (
    <Dialog title={`Permissions: ${title}`} onClose={onClose} wide>
      {grant && (
        <p className="text-xs mt-0">
          What this app may see and do.{" "}
          <InfoTip label="these permissions">Most people only need “What it can see”; the fields below are for advanced setups.</InfoTip>
        </p>
      )}
      <CredentialReads kind="client" id={clientId} onModel={(m) => setCollectionsMode(m === "collections")} />
      {/* Each control is disabled on its own, not through one wrapping fieldset, so the (i) help stays usable while the form is locked. */}
      <div>
        {draft && (
          <>
            <div className="mb-3">
              <span className="label-row">
                <label htmlFor="grant-source">Saves new notes into</label>
                <InfoTip label="Saves new notes into">The source where new pages this app writes are saved.</InfoTip>
              </span>
              <select id="grant-source" disabled={locked} value={draft.source} onChange={(e) => edit({ ...draft, source: e.target.value })}>
                {!available.has(draft.source) && <option value={draft.source}>{draft.source} (unavailable)</option>}
                {sources.map((s) => <option key={s.id} value={s.id}>{s.name === s.id ? s.id : `${s.name} (${s.id})`}</option>)}
              </select>
            </div>
            {/* Once collections decide what it reads, its own list changes nothing, so it is not shown. */}
            {!collectionsMode && <fieldset className="plain-fieldset" disabled={locked}>
              <legend>Sources it reads</legend>
              {[...sources, ...draft.reads.filter((id) => !available.has(id)).map((id) => ({ id, name: `${id} (unavailable)`, federated: false }))].map((s) => (
                <label className="checkbox-label" key={s.id}>
                  <input
                    type="checkbox"
                    checked={draft.reads.includes(s.id)}
                    onChange={(e) => edit({ ...draft, reads: e.target.checked ? [...draft.reads, s.id] : draft.reads.filter((id) => id !== s.id) })}
                  />
                  {s.name}
                </label>
              ))}
            </fieldset>}
            <div className="mb-3">
              <span className="label-row">
                <label htmlFor="grant-fence">Only under these folders</label>
                <InfoTip label="Only under these folders">How the addresses of the pages it may write must begin, one per line.</InfoTip>
              </span>
              <textarea id="grant-fence" rows={2} disabled={locked} value={draft.prefixes} onChange={(e) => edit({ ...draft, prefixes: e.target.value })} placeholder="projects/acme" />
              <p className="text-xs mt-1 mb-0">Empty: it may write anywhere in the source it saves into.</p>
            </div>
            {/* The (i) sits in the first legend, which a disabled fieldset leaves enabled. */}
            <fieldset className="plain-fieldset" disabled={locked}>
              <legend>What may it do? <InfoTip label="What may it do">Reading is enough to ask questions. An app that may change settings can change how Memrain works for everybody.</InfoTip></legend>
              {SCOPES.map((s) => (
                <label className="checkbox-label" key={s.id}>
                  <input
                    type="checkbox"
                    checked={draft.scopes.includes(s.id)}
                    onChange={(e) => edit({ ...draft, scopes: e.target.checked ? [...draft.scopes, s.id] : draft.scopes.filter((x) => x !== s.id) })}
                  />
                  <span>{s.name}<span className="muted small"> ({s.about})</span></span>
                </label>
              ))}
            </fieldset>
            <div className="mb-3">
              <span className="label-row">
                <label htmlFor="grant-surface">Tool set</label>
                <InfoTip label="which tools it is shown">How many of Memrain's tools the app sees. A bigger set never lets it do more than you allowed above.</InfoTip>
              </span>
              <select id="grant-surface" disabled={locked} value={draft.surface} onChange={(e) => edit({ ...draft, surface: e.target.value })}>
                {Object.entries(SURFACES).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
            </div>
            <div className="mb-3">
              <span className="label-row">
                <label htmlFor="grant-list">Shown at the start</label>
                <InfoTip label="what it is shown at the start">How many tools of its set the app sees when a conversation begins. A shorter list leaves more room for the conversation, and the app asks for another tool when it needs one. Codex, ChatGPT, Cursor and the Claude app read the list only once, so the everyday tools suit them better than the short list.</InfoTip>
              </span>
              <select id="grant-list" disabled={locked} value={draft.list} onChange={(e) => edit({ ...draft, list: e.target.value })}>
                {Object.entries(TOOL_LISTS).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
            </div>
            <div className="mb-3">
              <span className="label-row">
                <label htmlFor="grant-budget">Daily limit (USD)</label>
                <InfoTip label="the daily limit">Most it may spend on AI calls per day, or unlimited. 0 turns its paid calls off.</InfoTip>
              </span>
              <input id="grant-budget" disabled={locked} value={draft.budget} onChange={(e) => edit({ ...draft, budget: e.target.value })} placeholder="unlimited" />
            </div>
            <div className="mb-3">
              <span className="label-row">
                <label htmlFor="grant-floor">Reads text written by</label>
                <InfoTip label="Reads text written by">Memrain remembers who wrote each text. Pick fewer writers to keep what others wrote away from this app.</InfoTip>
              </span>
              <select id="grant-floor" disabled={locked} value={draft.floor} onChange={(e) => edit({ ...draft, floor: e.target.value })}>
                {Object.entries(WRITERS).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
            </div>
          </>
        )}
      </div>

      {error && (
        <p role="alert" className="error-text text-sm">
          {error}{" "}
          {stale && <button type="button" className="btn btn-secondary" onClick={keepEdits}>Refresh and keep my edits</button>}
          {needsReload && <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void reload()}>Reload permissions</button>}
        </p>
      )}

      {preview && (
        <div aria-live="polite">
          <h3 className="text-sm">Review changes</h3>
          {preview.changed.length === 0 ? (
            <p className="text-sm">Nothing changes. Applying still records that you tried.</p>
          ) : (
            <table>
              <thead><tr><th>Permission</th><th>Current</th><th>Proposed</th></tr></thead>
              <tbody>
                {LABELS.filter(([key]) => preview.changed.includes(key)).map(([key, label]) => (
                  <tr key={key}>
                    <th>{label}</th>
                    <td className="wrap-anywhere">{show(key, preview.before[key])}</td>
                    <td className="wrap-anywhere">{show(key, preview.after[key])}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {implications(preview).map((line) => <p key={line} className="text-xs">{line}</p>)}
          {preview.widens.length > 0 && (
            <p className="text-xs text-warning">
              Gives more access ({preview.widens.map((f) => LABELS.find(([k]) => k === f)?.[1] ?? f).join(", ")}), so applying asks for your passkey.
            </p>
          )}
        </div>
      )}

      {saved && <p role="status" className="text-sm">Permissions saved.</p>}
      <div className="row-end mt-3">
        <button type="button" className="btn btn-secondary" onClick={onClose}>Close</button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || needsReload || !draft}
          onClick={() => void (preview ? apply() : runPreview())}
        >
          {busy ? "Checking..." : preview ? "Apply reviewed changes" : "Preview changes"}
        </button>
      </div>
    </Dialog>
  );
}

function describe(e: ApiError): string {
  if (e.code === "invalid_grant" && Array.isArray(e.body.reasons)) {
    return (e.body.reasons as { detail?: string }[]).map((r) => r.detail ?? "").filter(Boolean).join("; ");
  }
  if (e.code === "reauth_required") return "This change gives more access, so confirm it with your passkey.";
  return errorSentence(e);
}
