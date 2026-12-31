import { useId, useState } from "react";
import { automationApi } from "../api-automation.ts";
import { CopyField } from "../components/CopyField.tsx";
import { Dialog } from "../components/Dialog.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { PublicAddressTip } from "../components/PublicAddressTip.tsx";
import { SecretEnds, SecretEndsField, secretEndsSoon } from "../components/SecretEnds.tsx";
import {
  adminConsentErrorCopy,
  adminConsentLine,
  clientRejectedNote,
  connectButtonLabel,
  connectMergeNote,
  driveChoiceNote,
  exclusiveServices,
  privateChosen,
  soloChosen,
  initialServices,
  keyPanelView,
  providerLabel,
  serviceGroups,
  serviceHint,
  serviceLabel,
  sourcesFor,
  tenantChangeEffect,
  tenantChoice,
  tenantFromForm,
  toggleService,
  safeAuthorizeUrl,
  type AdminConsentView,
  type CollectionChoiceView,
  type ConnectPlacementBody,
  type ConnectorAccountView,
  type ConnectorProviderView,
  type OAuthClientView,
  type SourceView,
  type TenantChoice,
} from "../lib/automation.ts";
import { ApiError } from "../lib/passkey-fetch.ts";
import { CeremonyError, failureCode, withReauth } from "../lib/passkey-ceremony.ts";
import { passkeyErrorCopy } from "../lib/passkey.ts";
import { describeError } from "../hooks.ts";
import { goToConsent } from "./connection-actions.ts";
import { PlacementField } from "./ConnectionPlacement.tsx";
import { NewSource } from "./ConnectionNewSource.tsx";
import { fmtDate } from "../lib/format.ts";

interface Props {
  provider: ConnectorProviderView;
  sources: SourceView[];
  /** The connected accounts, so the form can say when a connect adds to one. */
  accounts: ConnectorAccountView[];
  client: OAuthClientView | null;
  /** Opens the tab with your own sign-in apps and the administrator's approval. */
  onProviders: () => void;
  connectorsOn: boolean;
  /** The list the sources came from: its last failure and how to read it again. */
  refresh: { error: unknown; reload: () => void };
  /** Where a source nobody reads yet may go. Undefined while access does not go through collections: nothing is asked. */
  collections?: CollectionChoiceView[];
  onDone: (message: string) => void;
  onError: (e: unknown) => void;
}

/** The API-key field of a provider's panel; an account row focuses it to take a replacement key. */
export function providerKeyFieldId(provider: string): string {
  return `connect-key-${provider}`;
}

/** One provider: what to read and where to put it, then connect. */
export function ProviderPanel({ provider: p, sources, accounts, client, onProviders, connectorsOn, refresh, collections, onDone, onError }: Props) {
  const name = providerLabel(p.id);
  const [services, setServices] = useState<string[]>(() => initialServices(p));
  const fitting = sourcesFor(p.service_kinds, services, sources, privateChosen(p, services));
  const [sourceId, setSourceId] = useState("");
  const [adding, setAdding] = useState(false);
  // A source just added stays the choice until the refreshed list holds it, so no other one takes its place unseen.
  const [added, setAdded] = useState<{ id: string; kind: string } | null>(null);
  const awaited = added !== null && sourceId === added.id && services.some((s) => (p.service_kinds[s] ?? []).includes(added.kind))
    && !sources.some((s) => s.id === added.id) ? added.id : null;
  const chosen = awaited ?? (fitting.some((s) => s.id === sourceId) ? sourceId : fitting[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const sourceFieldId = useId();
  const kinds = [...new Set(services.flatMap((s) => p.service_kinds[s] ?? []))];
  const mergeNote = chosen === "" ? null : connectMergeNote(p.id, services, chosen, accounts);
  const driveNote = driveChoiceNote(p.id, services);

  const toggle = (svc: string, on: boolean) => setServices((cur) => toggleService(p, cur, svc, on));
  // Collections mode: a source in no collection is placed (or kept private) by an explicit choice, previewed first.
  const unplaced = collections !== undefined && fitting.find((s) => s.id === chosen)?.collection_id === null;
  const placedId = collections === undefined ? null : fitting.find((s) => s.id === chosen)?.collection_id ?? null;
  // The source's collection by name (somebody else's private one never reaches this form).
  const placedIn = placedId === null ? null : collections?.find((c) => c.id === placedId)?.display_name ?? placedId;
  const [placement, setPlacement] = useState<ConnectPlacementBody | null>(null);
  // Bumped when access moved since the preview: the field starts over and asks again.
  const [placementRound, setPlacementRound] = useState(0);

  const [key, setKey] = useState("");
  const keyField = providerKeyFieldId(p.id);
  const keyView = keyPanelView(p);
  // An opt-in service (Slack's private channels) adds to another one and never connects alone.
  const optIn = p.opt_in_services ?? [];
  const ready = connectorsOn && chosen !== "" && awaited === null && services.some((s) => !optIn.includes(s)) && (p.auth === "oauth" || key.trim() !== "")
    && (!unplaced || placement !== null);
  // A provider that also takes a pasted token connects with it when one is given, else through its consent page.
  // Your own Slack always signs in: a pasted token is the workspace bot's.
  const takesPaste = p.auth === "oauth" && p.pasted_token === true && !soloChosen(p, services);
  const pasted = takesPaste && key.trim() !== "";

  const connect = async () => {
    setBusy(true);
    try {
      const place = unplaced && placement !== null ? placement : undefined;
      if (p.auth === "oauth" && !pasted) {
        await goToConsent(p.id, chosen, services, undefined, place);
        return;
      }
      await withReauth(() => automationApi.saveApiKey(p.id, chosen, services, key.trim(), place));
      setKey("");
      onDone(`${name} is connected. Sync stays off until you switch it on.`);
    } catch (e) {
      if (e instanceof ApiError && e.code === "revision_conflict") setPlacementRound((n) => n + 1);
      onError(e);
    }
    setBusy(false);
  };

  return (
    <section className="panel provider-panel" aria-labelledby={`${sourceFieldId}-title`}>
      <div className="panel-head">
        <h3 className="panel-title" id={`${sourceFieldId}-title`}>{name}</h3>
        {client && <span className="badge badge-read">Your own app</span>}
      </div>
      {p.client_rejected && (
        <p className="error-text" role="alert">
          {name} refuses your app now, so connecting may fail. <button type="button" className="btn-link" onClick={onProviders}>Fix it under Providers</button>
        </p>
      )}

      <form className="connect-form" onSubmit={(e) => { e.preventDefault(); void connect(); }}>
        {p.services.length > 1 && serviceGroups(p).map((group) => (
          <fieldset className="connect-services" key={group.legend}>
            <legend>{group.legend}</legend>
            <div className="checkbox-group">
              {/* Services that go into sources of different kinds connect one at a time: a single choice. */}
              {group.services.map((svc) => (
                <label key={svc} className="checkbox-label">
                  {exclusiveServices(p)
                    ? <input type="radio" name={`${sourceFieldId}-service`} checked={services.includes(svc)} onChange={() => setServices([svc])} />
                    : <input type="checkbox" checked={services.includes(svc)} onChange={(e) => toggle(svc, e.target.checked)} />}
                  {serviceLabel(p.id, svc)}
                  {serviceHint(p.id, svc) !== null && <span className="muted small"> ({serviceHint(p.id, svc)})</span>}
                </label>
              ))}
            </div>
          </fieldset>
        ))}
        {driveNote !== null && <p className="hint connect-drive-note">{driveNote}</p>}
        {services.length > 0 && (fitting.length > 0 || awaited !== null) && (
        <div className="field connect-source">
          <span className="label-row">
            <label htmlFor={sourceFieldId}>Save into</label>
            {!adding && <button type="button" className="btn-link" onClick={() => setAdding(true)}>New source</button>}
          </span>
          <select id={sourceFieldId} value={chosen} onChange={(e) => setSourceId(e.target.value)}>
            {awaited !== null && <option value={awaited}>{awaited}</option>}
            {fitting.map((s) => {
              const inColl = s.collection_id ? collections?.find((c) => c.id === s.collection_id)?.display_name ?? s.collection_id : null;
              return <option key={s.id} value={s.id}>{inColl ? `${s.id} (${inColl})` : s.id}</option>;
            })}
          </select>
        </div>
        )}
        {services.length > 0 && kinds[0] !== undefined && (adding || (fitting.length === 0 && awaited === null)) && (
          <NewSource
            key={`${kinds[0]}:${sources.length}`}
            kind={kinds[0]}
            ownerOnly={privateChosen(p, services)}
            disabled={busy || !connectorsOn}
            onAdded={(id) => { setAdded({ id, kind: kinds[0]! }); setSourceId(id); setAdding(false); onDone(`Source ${id} is added. Now connect the account.`); }}
          />
        )}
        {awaited !== null && (refresh.error === null ? (
          <p className="hint" role="status">Getting {awaited} ready…</p>
        ) : (
          <p className="error-text" role="alert">
            {awaited} is added, but the list of sources could not be read again: {describeError(refresh.error)}{" "}
            <button type="button" className="btn-link" onClick={refresh.reload}>Try again</button>
          </p>
        ))}
        {mergeNote !== null && <p className="hint connect-merge-note">{mergeNote}</p>}
        {placedIn !== null && (
          <p className="hint connect-collection-note">Goes into <strong>{placedIn}</strong>: every app that reads {placedIn} reads what this account brings in.</p>
        )}
        {unplaced && (
          <PlacementField
            key={`${chosen}:${placementRound}`}
            sourceId={chosen}
            collections={collections ?? []}
            disabled={busy || !connectorsOn}
            onChange={setPlacement}
          />
        )}
        {p.auth === "api_key" && keyView.tokenUrl !== null && (
          <a className="btn btn-secondary" href={keyView.tokenUrl} target="_blank" rel="noopener noreferrer">{keyView.connect}</a>
        )}
        {p.auth === "api_key" && (
          <div className="field connect-key">
            <span className="label-row">
              <label htmlFor={keyField}>{keyView.label}</label>
              {p.id === "github" && (
                <InfoTip label="the GitHub token">
                  GitHub opens its page for a new fine-grained token: pick the repositories, give read-only access to Issues and Pull
                  requests, then paste the token here. Classic tokens (ghp_…) don't work. After saving, choose the repositories under Manage.
                </InfoTip>
              )}
            </span>
            <input
              id={keyField}
              type="password"
              value={key}
              autoComplete="off"
              spellCheck={false}
              placeholder={keyView.placeholder}
              onChange={(e) => setKey(e.target.value)}
            />
          </div>
        )}
        {takesPaste && (
          <div className="field connect-key">
            <span className="label-row">
              <label htmlFor={keyField}>{name} bot token (optional)</label>
              <InfoTip label="the bot token" textId={`${keyField}-hint`}>
                Leave the token empty to sign in to {name} with an app. Or paste the Bot User OAuth Token of an internal app you created for
                this workspace; it is checked with {name} and may only read.
              </InfoTip>
            </span>
            <input
              id={keyField}
              type="password"
              value={key}
              autoComplete="off"
              spellCheck={false}
              placeholder="xoxb-…"
              aria-describedby={`${keyField}-hint`}
              onChange={(e) => setKey(e.target.value)}
            />
          </div>
        )}
        <button className="btn btn-primary" type="submit" disabled={busy || !ready} aria-label={p.auth === "api_key" ? keyView.submit : connectButtonLabel(p.id, services)}>
          {busy ? (p.auth === "oauth" && !pasted ? "Opening…" : "Checking…") : p.auth === "api_key" ? keyView.submit : connectButtonLabel(p.id, services)}
        </button>
      </form>
      {privateChosen(p, services) && (
        <p className="hint">
          {soloChosen(p, services) ? "It reads every channel, group message and direct message you are in, private ones included" : "It reads every chat you are in, one-to-one chats included"}, so
          it is saved only into a source nobody but you can read. <a href="#access">See or change which sources are only for you</a>.{" "}
          <InfoTip label={`your own ${name}`}>
            Signs you in to {name} as yourself and reads into the chat source you pick.
          </InfoTip>
        </p>
      )}

    </section>
  );
}

/** One provider's setup: your own sign-in app, and the approval an administrator gives once. */
export function ProviderSettings({ provider: p, client, adminConsent, connectorsOn, onDone, onError }: Pick<Props, "provider" | "client" | "connectorsOn" | "onDone" | "onError"> & {
  /** The administrator's approval: undefined when the provider has none, null until it is given. */
  adminConsent?: AdminConsentView | null;
}) {
  const titleId = useId();
  const rejected = clientRejectedNote(p.id, p.client_rejected);
  return (
    <section className="panel provider-panel" aria-labelledby={titleId}>
      <div className="panel-head">
        <h3 className="panel-title" id={titleId}>{providerLabel(p.id)}</h3>
        {client && <span className="badge badge-read">Your own app</span>}
      </div>
      {rejected !== null && <p className="error-text" role="alert">{rejected}</p>}
      {adminConsent !== undefined && <OrganisationApproval provider={p.id} consent={adminConsent} connectorsOn={connectorsOn} />}
      <OwnAppSettings provider={p} client={client} onDone={onDone} onError={onError} />
    </section>
  );
}

/** A failed approval start: a passkey step that did not finish says so; anything else as the connector routes word it. */
function approvalError(e: unknown): string {
  if (e instanceof CeremonyError || (e instanceof ApiError && (e.code === "reauth_required" || e.code === "cooldown"))) {
    return passkeyErrorCopy(failureCode(e));
  }
  return e instanceof ApiError ? adminConsentErrorCopy(e.code, describeError(e)) : describeError(e);
}

/**
 * The organization-wide approval a Microsoft 365 administrator gives once, so
 * you can connect what your organization lets only an administrator approve. Starting it asks for a passkey confirmation.
 */
function OrganisationApproval({ provider, consent, connectorsOn }: { provider: string; consent: AdminConsentView | null; connectorsOn: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const approve = async () => {
    setBusy(true);
    setError("");
    try {
      const { consent_url } = await withReauth(() => automationApi.adminConsent(provider));
      const target = safeAuthorizeUrl(consent_url);
      if (!target) throw new Error("The server returned an approval address that is not https. Nothing was opened.");
      window.location.assign(target);
      return;
    } catch (e) {
      setError(approvalError(e));
    }
    setBusy(false);
  };
  return (
    <div className="org-approval">
      {consent !== null && <p className="dialog-text">{adminConsentLine(consent)}</p>}
      <button className="btn btn-secondary" disabled={busy || !connectorsOn} onClick={() => void approve()}>
        {busy ? "Opening…" : consent !== null ? "Approve again" : "Approve for my organization"}
      </button>
      <p className="hint">
        Needs a Microsoft 365 administrator. Lets you connect Teams chats, Teams meeting transcripts and SharePoint.
      </p>
      {error && <p className="error-text" role="alert">{error}</p>}
    </div>
  );
}

const TENANT_OPTIONS: ReadonlyArray<{ value: TenantChoice; label: string }> = [
  { value: "common", label: "Work, school and personal accounts (common)" },
  { value: "organizations", label: "Work or school accounts only" },
  { value: "consumers", label: "Personal accounts only (consumers)" },
  { value: "tenant", label: "One organization: its directory ID or domain" },
];

/** How a saved app's tenant reads next to its client id. */
function tenantSummary(tenant: string | null, fallback: string): string {
  const t = tenant ?? fallback;
  const option = TENANT_OPTIONS.find((o) => o.value === t);
  return option ? option.label.replace(/ \(.*\)$/, "").toLowerCase() : `directory ${t}`;
}

/** Who may sign in to the app: an audience, or one directory by id or domain. It must match the app's supported account types. */
function TenantFields({ choice, directory, invalid, onChoice, onDirectory }: {
  choice: TenantChoice;
  directory: string;
  invalid: boolean;
  onChoice: (c: TenantChoice) => void;
  onDirectory: (v: string) => void;
}) {
  const whoField = useId();
  const dirField = useId();
  return (
    <>
      <div className="field">
        <span className="label-row">
          <label htmlFor={whoField}>Who can sign in</label>
          <InfoTip label="account types">
            It must match the app's supported account types. To read a personal and a work account with one app, choose common.
          </InfoTip>
        </span>
        <select id={whoField} value={choice} onChange={(e) => onChoice(e.target.value as TenantChoice)}>
          {TENANT_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </div>
      {choice === "tenant" && (
        <div className="field">
          <label htmlFor={dirField}>Directory (tenant) ID or domain</label>
          <input
            id={dirField}
            value={directory}
            autoComplete="off"
            spellCheck={false}
            placeholder="contoso.onmicrosoft.com"
            aria-invalid={invalid}
            aria-describedby={invalid ? `${dirField}-error` : undefined}
            onChange={(e) => onDirectory(e.target.value)}
          />
          {invalid && (
            <p className="error-text" id={`${dirField}-error`}>
              Enter a directory ID like 0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d, or a domain like contoso.onmicrosoft.com.
            </p>
          )}
        </div>
      )}
    </>
  );
}

/** What the server said a confirmed app change would strand: how many accounts, and for a tenant change, from where to where. */
interface ReplaceAsk {
  accounts: number;
  change: "app" | "tenant" | "remove";
  from: string;
  to: string;
}

function replaceAsk(body: Record<string, unknown>): ReplaceAsk {
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    accounts: typeof body.accounts === "number" ? body.accounts : 1,
    change: body.change === "tenant" || body.change === "remove" ? body.change : "app",
    from: text(body.tenant_from),
    to: text(body.tenant_to),
  };
}

/** Bring-your-own OAuth app: the callback to register, then the app's id and secret. The secret is never shown again. */
function OwnAppSettings({ provider: p, client, onDone, onError }: {
  provider: ConnectorProviderView;
  client: OAuthClientView | null;
  onDone: (message: string) => void;
  onError: (e: unknown) => void;
}) {
  const name = providerLabel(p.id);
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [endsOn, setEndsOn] = useState("");
  // A reminder links here: the saved app and its form are open when the secret is about to end.
  const [startOpen] = useState(() => secretEndsSoon(client?.secret_ends_on));
  const [askRemove, setAskRemove] = useState(false);
  const [askReplace, setAskReplace] = useState<ReplaceAsk | null>(null);
  const idField = useId();
  const secretField = useId();
  const tenants = p.tenant_default !== null;
  const [choice, setChoice] = useState<TenantChoice>(() => tenantChoice(client?.tenant ?? null, p.tenant_default ?? "common"));
  const [directory, setDirectory] = useState(() => (client?.tenant && tenantChoice(client.tenant, "common") === "tenant" ? client.tenant : ""));
  const tenant = tenants ? tenantFromForm(choice, directory) : null;
  const tenantBad = tenants && choice === "tenant" && directory.trim() !== "" && tenant === null;

  const save = async (confirmReplace = false) => {
    setAskReplace(null);
    setBusy(true);
    try {
      await automationApi.saveClient(p.id, clientId.trim(), secret, tenants ? tenant ?? undefined : undefined, endsOn, confirmReplace);
      setClientId("");
      setSecret("");
      setEndsOn("");
      onDone(confirmReplace
        ? `Saved your ${name} app. Reconnect every ${name} account so it keeps syncing.`
        : `Saved your ${name} app. New connections and renewals use it.`);
    } catch (e) {
      // Another app id or tenant while accounts depend on the current one: say what it costs, then ask.
      if (e instanceof ApiError && e.code === "client_replace_requires_confirm") {
        setAskReplace(replaceAsk(e.body));
      } else {
        onError(e);
      }
    } finally {
      setBusy(false);
    }
  };

  const saveEnds = async (day: string | null) => {
    setBusy(true);
    try {
      await automationApi.setSecretEnds(p.id, day);
      onDone(day === null ? "End date removed." : "End date saved.");
      return true;
    } catch (e) {
      onError(e);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setAskRemove(false);
    setBusy(true);
    try {
      // The dialog is the confirmation the server asks for when accounts renew with the app.
      await automationApi.deleteClient(p.id, true);
      onDone(`Removed your ${name} app.`);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="own-app" open={startOpen}>
      <summary>Use your own OAuth app</summary>
      <div className="own-app-body">
        {client && (
          <p className="dialog-text m-0">
            Using <span className="mono">{client.client_id}</span>
            {tenants && <>, {tenantSummary(client.tenant, p.tenant_default ?? "common")}</>}, saved {fmtDate(client.updated_at)}.{" "}
            <button className="btn-link" disabled={busy} onClick={() => setAskRemove(true)}>Remove</button>
          </p>
        )}
        {client && p.client_secret_ends && <SecretEnds day={client.secret_ends_on ?? null} disabled={busy} onSave={saveEnds} />}
        {p.callback_uri ? (
          <div className="own-app-callback">
            <span className="field-label">
              {p.id === "microsoft" ? "Paste this address into the Microsoft app, under Web" : "Paste this address into the app as its redirect URL"}
            </span>
            <CopyField value={p.callback_uri} label={`Callback URL for ${name}`} />
          </div>
        ) : (
          <p className="hint">Memrain has no web address set yet, and the app needs one to send people back here. <PublicAddressTip /></p>
        )}
        <form className="own-app-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <div className="field">
            <span className="label-row">
              <label htmlFor={idField}>Client ID</label>
              {p.id === "microsoft" && (
                <InfoTip label="where to find the Microsoft values">
                  The client ID is the app's Application (client) ID on its Overview page. The secret is the Value column under
                  Certificates &amp; secrets, shown once when you add it; the Secret ID beside it is not the secret.
                </InfoTip>
              )}
            </span>
            <input id={idField} value={clientId} autoComplete="off" spellCheck={false} onChange={(e) => setClientId(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor={secretField}>Client secret</label>
            <input id={secretField} type="password" value={secret} autoComplete="new-password" onChange={(e) => setSecret(e.target.value)} />
          </div>
          {p.client_secret_ends && (
            <SecretEndsField
              value={endsOn}
              help={<>The Expires column beside the secret, under Certificates &amp; secrets. Every {name} account stops syncing on that day.</>}
              onChange={setEndsOn}
            />
          )}
          {tenants && (
            <TenantFields
              choice={choice}
              directory={directory}
              invalid={tenantBad}
              onChoice={setChoice}
              onDirectory={setDirectory}
            />
          )}
          <button
            className="btn btn-secondary"
            type="submit"
            disabled={busy || clientId.trim() === "" || secret === "" || (tenants && tenant === null)}
          >
            {client ? "Replace app" : "Save app"}
          </button>
        </form>
      </div>
      {askReplace !== null && askReplace.change === "tenant" && (
        <Dialog title={`Change who can sign in to your ${name} app?`} onClose={() => setAskReplace(null)}>
          <p className="dialog-text">
            {askReplace.accounts === 1 ? "One connected account renews" : `${askReplace.accounts} connected accounts renew`} its access
            through <span className="mono">{askReplace.from}</span>. After the change every connected {name} account stops syncing
            until you choose <strong>Reconnect</strong> on its row. {tenantChangeEffect(askReplace.to)}
          </p>
          <div className="dialog-actions">
            <button className="btn btn-secondary" onClick={() => setAskReplace(null)}>Cancel</button>
            <button className="btn btn-danger" disabled={busy} onClick={() => void save(true)}>Change tenant</button>
          </div>
        </Dialog>
      )}
      {askReplace !== null && askReplace.change !== "tenant" && (
        <Dialog title={`Replace your ${name} app?`} onClose={() => setAskReplace(null)}>
          <p className="dialog-text">
            {askReplace.accounts === 1 ? "One connected account renews" : `${askReplace.accounts} connected accounts renew`} its access with
            {client ? <> <span className="mono">{client.client_id}</span></> : " the server's app"}. After the replacement every connected
            {" "}{name} account stops syncing until you choose <strong>Reconnect</strong> on its row. To renew an expiring secret, keep the
            same client ID: that needs no reconnect.{" "}
            <InfoTip label="replacing an app">Access granted to one app cannot be renewed by another.</InfoTip>
          </p>
          <div className="dialog-actions">
            <button className="btn btn-secondary" onClick={() => setAskReplace(null)}>Cancel</button>
            <button className="btn btn-danger" disabled={busy} onClick={() => void save(true)}>Replace app</button>
          </div>
        </Dialog>
      )}
      {askRemove && client && (
        <Dialog title={`Remove your ${name} app?`} onClose={() => setAskRemove(false)}>
          <p className="dialog-text">
            <span className="mono">{client.client_id}</span> and its secret are forgotten. New connections fall back to the
            server's app, if one is configured. Connected {name} accounts that renew with this app stop syncing until you
            choose <strong>Reconnect</strong> on their rows.
          </p>
          <div className="dialog-actions">
            <button className="btn btn-secondary" onClick={() => setAskRemove(false)}>Cancel</button>
            <button className="btn btn-danger" disabled={busy} onClick={remove}>Remove app</button>
          </div>
        </Dialog>
      )}
    </details>
  );
}
