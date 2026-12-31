import { Fragment, useId, useState } from "react";
import { automationApi } from "../api-automation.ts";
import type { CollectionsOverview } from "../api-collections.ts";
import { AccountPicker } from "../components/account/AccountPicker.tsx";
import { HeldDeletes, SettledDeletes } from "../components/account/HeldDeletes.tsx";
import { MailTiersRow } from "../components/account/MailTiers.tsx";
import { chooseLabel, pickersFor, type PickerKind } from "../components/account/pickers.ts";
import { HistoryRow, type HistoryCalls } from "../components/AccountHistory.tsx";
import { SourceCollection } from "../components/CollectionChange.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { useNow } from "../hooks.ts";
import {
  accountView,
  addableServices,
  addServiceLabel,
  capsChange,
  factsUnavailable,
  grantNote,
  lastRunText,
  ownerText,
  parseCaps,
  providerLabel,
  type ConnectorAccountView,
} from "../lib/automation.ts";
import { accessNames, nameOf } from "../lib/collections.ts";
import { fmtAgo, fmtInt, fmtUsd } from "../lib/format.ts";
import { withReauth } from "../lib/passkey-ceremony.ts";
import { FactsPanel, FactsSummary, OnOffBadge } from "./ConnectionFacts.tsx";
import { providerKeyFieldId } from "./ConnectionProviders.tsx";
import { actionError, goToConsent, kindOf, OWNER_CALLS, picked } from "./connection-actions.ts";

const HISTORY_CALLS: HistoryCalls = {
  load: (id) => automationApi.history(id),
  count: (id, days) => automationApi.countOlder(id, days),
  save: (id, choice) => withReauth(() => automationApi.setHistory(id, choice)),
  errorText: actionError,
};

/** Every granted permission only reads: Google's "readonly" scopes, Microsoft's ".Read" ones. */
const readOnlyScopes = (scopes: string[]) => scopes.every((x) => /readonly|\.Read(\.|$)|:read$/i.test(x));

/**
 * One account in the list: its line in the table, what waits for you under it, and everything else behind Manage.
 */
export function AccountEntry({ account: a, columns, connectorsOn, keyBased, onOpen, onDone, onError, onAddAccount, collections, onPlaced }: {
  account: ConnectorAccountView;
  /** How many columns the table has: what stands under the line spans them. */
  columns: number;
  connectorsOn: boolean;
  /** An API-key provider: a reconnect is the key saved again, not a consent page. */
  keyBased: boolean;
  onOpen: (kind: "disconnect" | "delete" | "contacts") => void;
  onDone: (message: string) => void;
  onError: (e: unknown) => void;
  /** Opens the tab that adds an account, where a key is saved again, and focuses that field. */
  onAddAccount: (fieldId: string) => void;
  collections: CollectionsOverview | null;
  onPlaced: (message: string) => void;
}) {
  const now = useNow(30_000);
  // Connected by somebody else on a server that once held more than one person: what it reads stays theirs.
  const memberOwned = a.member_id !== null;
  const view = accountView(a, now, connectorsOn);
  const [busy, setBusy] = useState(false);
  // Details and every action except a reconnect wait behind Manage, so a long list stays one line per account.
  const [manage, setManage] = useState(false);
  const panelId = useId();
  const [picking, setPicking] = useState<PickerKind | null>(null);
  const pickerId = useId();
  const reconnectNotice = a.notices.find((n) => n.kind === "needs_reconnect");
  const grant = grantNote(a, now);
  const pickers = memberOwned || !connectorsOn ? [] : pickersFor({ ...picked(a), status: a.status });
  const addable = memberOwned ? [] : addableServices(a, connectorsOn);
  const [editingCaps, setEditingCaps] = useState(false);
  const [editingFacts, setEditingFacts] = useState(false);

  const run = async (work: () => Promise<string | null>) => {
    setBusy(true);
    try {
      const message = await work();
      if (message) onDone(message);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  const toggleSync = () => run(async () => {
    const r = await automationApi.setSync(a.id, !a.enabled);
    return r.enabled ? `Sync is on for ${a.account_label}.` : `Sync is off for ${a.account_label}. Its pages stay.`;
  });
  const name = providerLabel(a.provider);
  const enterKeyAgain = () => onAddAccount(providerKeyFieldId(a.provider));
  const reconnect = () => run(async () => {
    await goToConsent(a.provider, a.source_id, a.services, a.id);
    return null;
  });
  // One grant for every service the account will read; the server keeps the ones it reads either way.
  const addService = (svc: string) => run(async () => {
    await goToConsent(a.provider, a.source_id, [...a.services, svc], a.id);
    return null;
  });
  const retryHeld = () => run(async () => {
    const r = await automationApi.retryHeld(a.id);
    return `${fmtInt(r.retried)} held ${r.retried === 1 ? "item" : "items"} will be tried again on the next sync.`;
  });

  const waits = view.canReconnect || (!memberOwned && grant?.warn) || (a.contacts_confirmed === false && !memberOwned && a.status === "active")
    || a.held_deletes > 0 || a.held_items > 0;

  return (
    <tbody className="account-entry" aria-busy={busy}>
      <tr>
        <th scope="row" className="account-cell">
          {/* An address breaks after its @, not inside a word. */}
          <span className="account-name mono">{a.account_label.split(/(?<=@)/).map((part, i) => <Fragment key={i}>{i > 0 && <wbr />}{part}</Fragment>)}</span>
          <span className="cell-sub">{kindOf(a)}</span>
        </th>
        <td data-label="State">
          <span className={`dot dot-${view.tone}`} aria-hidden="true" /> <span className="account-state">{view.label}</span>
        </td>
        <td data-label="Last sync">{a.last_success_at ? fmtAgo(a.last_success_at, now) : "never"}</td>
        <td data-label="Daily limits">
          {fmtUsd(a.spend_cap_usd_daily)} · {fmtInt(a.item_cap_daily)} items
          {(Number(a.spend_cap_usd_daily) === 0 || a.item_cap_daily === 0) && <>{" "}<OnOffBadge on={false} text="Sync held: a limit is 0" /></>}
        </td>
        {collections && (
          <td data-label="Who can read">
            <SourceCollection sourceId={a.source_id} label={a.account_label} view={collections} onChanged={onPlaced} />
          </td>
        )}
        <td className="row-actions">
          {view.canReconnect && !keyBased && !memberOwned && (
            <button
              className="btn btn-primary btn-sm"
              disabled={busy || !connectorsOn}
              aria-label={`Reconnect ${a.account_label}`}
              onClick={reconnect}
            >
              Reconnect
            </button>
          )}
          {view.canReconnect && keyBased && (
            <button
              className="btn btn-primary btn-sm"
              disabled={!connectorsOn}
              aria-label={`Enter the ${name} key again: ${a.account_label}`}
              onClick={enterKeyAgain}
            >
              Enter the {name} key again
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            aria-expanded={manage}
            aria-controls={manage ? panelId : undefined}
            aria-label={`Manage ${a.account_label}`}
            onClick={() => setManage(!manage)}
          >
            Manage
          </button>
        </td>
      </tr>

      {waits && (
        <tr>
          <td colSpan={columns}>
            {view.canReconnect && keyBased && (
              <div className="account-attention warning-bar">
                <span>
                  {reconnectNotice?.detail ?? `${name} no longer accepts the stored key.`} Sync is paused and nothing was deleted.
                  Save the current {name} key again, into <span className="mono">{a.source_id}</span>; sync picks up
                  where it stopped.
                </span>
              </div>
            )}
            {view.canReconnect && !keyBased && (
              <div className="account-attention warning-bar">
                <span>
                  {grant?.warn ? grant.text : reconnectNotice?.detail ?? "The provider no longer accepts the stored access."} Sync is
                  paused and nothing was deleted; {memberOwned ? `${ownerText(a)} connected it, so it cannot be reconnected here.` : "reconnecting picks up where it stopped."}
                </span>
              </div>
            )}
            {!view.canReconnect && !memberOwned && grant?.warn && (
              <div className="account-attention warning-bar">
                <span>{grant.text}</span>
                <span className="attention-actions">
                  <button
                    className="btn btn-secondary btn-sm"
                    disabled={busy || !connectorsOn}
                    aria-label={`Reconnect now: ${a.account_label}`}
                    onClick={reconnect}
                  >
                    Reconnect now
                  </button>
                </span>
              </div>
            )}
            {a.contacts_confirmed === false && !memberOwned && a.status === "active" && (
              <div className="account-attention warning-bar">
                <span>These contacts wait for you: check how many people are added, then start the sync.</span>
                <span className="attention-actions">
                  <button className="btn btn-primary btn-sm" disabled={busy || !connectorsOn} aria-label={`Check the contacts of ${a.account_label}`} onClick={() => onOpen("contacts")}>
                    Check contacts
                  </button>
                </span>
              </div>
            )}
            <HeldDeletes account={picked(a)} waiting={a.held_deletes} foldersHere={!memberOwned} calls={OWNER_CALLS} onDone={onDone} />
            {a.held_items > 0 && (
              <div className="account-attention warning-bar">
                <span>{view.attention.find((t) => t.includes("item"))}: {a.held_ask ? <>they could not be saved. {a.held_ask}</> : "they failed or were too large to store."}</span>
                <span className="attention-actions">
                  <button className="btn btn-secondary btn-sm" disabled={busy} onClick={retryHeld}>Retry held items</button>
                </span>
              </div>
            )}
          </td>
        </tr>
      )}

      {manage && (
        <tr>
          <td colSpan={columns}>
            <div className="account-panel" id={panelId}>
              <SettledDeletes account={picked(a)} calls={OWNER_CALLS} onDone={onDone} />
              <section className="account-part" aria-labelledby={`${panelId}-reads`}>
                <h4 id={`${panelId}-reads`}>What it reads</h4>
                {(view.canToggleSync || pickers.length > 0 || addable.length > 0) && (
                  <div className="account-actions">
                    {view.canToggleSync && (
                      <button
                        className="btn btn-secondary btn-sm"
                        disabled={busy}
                        aria-label={`Turn sync ${a.enabled ? "off" : "on"} for ${a.account_label}`}
                        onClick={toggleSync}
                      >
                        {a.enabled ? "Turn sync off" : "Turn sync on"}
                      </button>
                    )}
                    {pickers.map((p) => (
                      <button
                        key={p.kind}
                        className="btn btn-secondary btn-sm"
                        disabled={busy}
                        aria-expanded={picking === p.kind}
                        aria-controls={picking === p.kind ? pickerId : undefined}
                        aria-label={chooseLabel(p.label, a.account_label)}
                        onClick={() => setPicking(picking === p.kind ? null : p.kind)}
                      >
                        {p.label}
                      </button>
                    ))}
                    {addable.map((svc) => (
                      <button
                        key={svc}
                        className="btn btn-secondary btn-sm"
                        disabled={busy}
                        aria-label={`${addServiceLabel(a.provider, svc)} to ${a.account_label}`}
                        onClick={() => addService(svc)}
                      >
                        {addServiceLabel(a.provider, svc)}
                      </button>
                    ))}
                  </div>
                )}
                {picking !== null && pickers.some((p) => p.kind === picking) && (
                  <AccountPicker
                    key={picking}
                    kind={picking}
                    account={picked(a)}
                    calls={OWNER_CALLS}
                    id={pickerId}
                    onClose={() => setPicking(null)}
                    onSaved={(message) => { setPicking(null); onDone(message); }}
                  />
                )}
                <dl className="kv account-meta">
                  <dt>Last sync</dt><dd>{a.last_success_at ? fmtAgo(a.last_success_at, now) : "never"}</dd>
                  <dt>Last run</dt>
                  <dd>
                    <span>{lastRunText(a.last_run)}</span>
                    {a.last_run && <span className="muted"> · {fmtAgo(a.last_run.at, now)}</span>}
                  </dd>
                  {grant && !grant.warn && <><dt>Access ends</dt><dd>{grant.text}</dd></>}
                  <HistoryRow
                    account={{ ...a, label: a.account_label }}
                    calls={HISTORY_CALLS}
                    locked={memberOwned ? "Whoever connected this account decides." : null}
                    onSaved={onDone}
                  />
                  {a.mail_tiers !== undefined && (
                    <MailTiersRow
                      account={picked(a)}
                      value={a.mail_tiers}
                      calls={OWNER_CALLS}
                      locked={memberOwned ? "Whoever connected this account decides." : null}
                      onSaved={onDone}
                    />
                  )}
                  <dt>Saved in</dt><dd title={a.source_id}>{nameOf(accessNames(collections), "source", a.source_id)}</dd>
                  <dt>Permissions</dt>
                  <dd>
                    {a.credential === null ? "No access saved" : a.credential.scopes.length === 0 ? "None" : (
                      <details className="account-scopes">
                        <summary>{readOnlyScopes(a.credential.scopes) ? "Read-only" : a.credential.scopes.length === 1 ? "1 permission" : `${a.credential.scopes.length} permissions`}</summary>
                        <span className="mono">{a.credential.scopes.join(" ")}</span>
                      </details>
                    )}
                  </dd>
                </dl>
              </section>

              <section className="account-part" aria-labelledby={`${panelId}-costs`}>
                <h4 id={`${panelId}-costs`}>What it costs</h4>
                <dl className="kv account-meta">
                  <dt>Daily limits</dt>
                  <dd className="num">
                    {Number(a.spend_cap_usd_daily) === 0 || a.item_cap_daily === 0
                      ? <><OnOffBadge on={false} text="Sync held: a limit is 0" />{" "}</>
                      : null}
                    {fmtUsd(a.spend_cap_usd_daily)} · {fmtInt(a.item_cap_daily)} items
                    <span className="muted"> · at most {fmtUsd(Number(a.spend_cap_usd_daily) * 30)} a month</span>{" "}
                    <button
                      className="btn-link"
                      aria-expanded={editingCaps}
                      aria-label={`Edit daily limits for ${a.account_label}`}
                      onClick={() => setEditingCaps(!editingCaps)}
                    >
                      Edit
                    </button>
                  </dd>
                  <dt>Facts</dt>
                  <dd>
                    <FactsSummary account={a} />{" "}
                    {(a.facts_extraction || factsUnavailable(a) === null) && (
                      <button
                        className="btn-link"
                        aria-expanded={editingFacts}
                        aria-label={`Fact extraction for ${a.account_label}`}
                        onClick={() => setEditingFacts(!editingFacts)}
                      >
                        {factsUnavailable(a) !== null ? "Turn off" : a.facts_extraction ? "Change" : "Set up"}
                      </button>
                    )}
                  </dd>
                </dl>
                {editingCaps && (
                  <CapsForm
                    account={a}
                    onClose={() => setEditingCaps(false)}
                    onSaved={(message) => { setEditingCaps(false); onDone(message); }}
                  />
                )}
                {editingFacts && (
                  <FactsPanel
                    account={a}
                    onClose={() => setEditingFacts(false)}
                    onSaved={(message) => { setEditingFacts(false); onDone(message); }}
                  />
                )}
              </section>

              {(view.canDisconnect || view.canDeleteData) && (
                <section className="account-part" aria-labelledby={`${panelId}-leaving`}>
                  <h4 id={`${panelId}-leaving`}>
                    Leaving{" "}
                    <InfoTip label="leaving">
                      Disconnecting ends Memrain's access and keeps what was already copied. Deleting that is a separate step, and shows first what
                      goes. To pause for a while, turn the sync off instead.
                    </InfoTip>
                  </h4>
                  <div className="account-actions">
                    {view.canDisconnect && (
                      <button
                        className="btn btn-danger btn-sm"
                        disabled={busy || !connectorsOn}
                        aria-label={`Disconnect ${a.account_label}`}
                        onClick={() => onOpen("disconnect")}
                      >
                        Disconnect…
                      </button>
                    )}
                    {view.canDeleteData && (
                      <button
                        className="btn btn-danger btn-sm"
                        disabled={busy}
                        aria-label={`Delete everything ${a.account_label} brought in`}
                        onClick={() => onOpen("delete")}
                      >
                        Delete its data…
                      </button>
                    )}
                  </div>
                </section>
              )}
            </div>
          </td>
        </tr>
      )}
    </tbody>
  );
}

/** An account's daily caps, whoever connected it: dollars to the cent and whole items. */
function CapsForm({ account: a, onClose, onSaved }: {
  account: ConnectorAccountView;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [spend, setSpend] = useState(Number(a.spend_cap_usd_daily).toFixed(2));
  const [items, setItems] = useState(String(a.item_cap_daily));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const id = useId();
  const caps = parseCaps(spend, items);
  const change = typeof caps === "string" ? {} : capsChange(a, caps);

  const save = async () => {
    setBusy(true);
    setError("");
    try {
      // Raising a cap asks for the passkey; lowering one does not.
      const r = await withReauth(() => automationApi.setCaps(a.id, change));
      onSaved(`Daily limits for ${a.account_label}: ${fmtUsd(r.spend_cap_usd_daily)} and ${fmtInt(r.item_cap_daily)} items. They apply from the next sync.`);
    } catch (e) {
      setError(actionError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="connect-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <div className="field">
        <label htmlFor={`${id}-spend`}>Daily spending limit (USD)</label>
        <input id={`${id}-spend`} inputMode="decimal" value={spend} onChange={(e) => setSpend(e.target.value)} />
      </div>
      <div className="field">
        <label htmlFor={`${id}-items`}>Daily item limit</label>
        <input id={`${id}-items`} inputMode="numeric" value={items} onChange={(e) => setItems(e.target.value)} />
      </div>
      <button type="submit" className="btn btn-primary btn-sm" disabled={busy || typeof caps === "string" || Object.keys(change).length === 0}>
        Save limits
      </button>
      <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>Cancel</button>
      {typeof caps === "string" && <p className="error-text" role="alert">{caps}</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
    </form>
  );
}
