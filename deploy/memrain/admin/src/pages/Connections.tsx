import { useEffect, useId, useRef, useState } from "react";
import { automationApi } from "../api-automation.ts";
import { useAsync, useDebounced, useNow, usePagedList, type AsyncState } from "../hooks.ts";
import { collectionsApi, type CollectionsOverview } from "../api-collections.ts";
import { SourceCollection } from "../components/CollectionChange.tsx";
import { Section } from "../components/Tile.tsx";
import { Dialog } from "../components/Dialog.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { TurnOnSetting } from "../components/TurnOnSetting.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { Tabs } from "../components/Tabs.tsx";
import { accountKind, fmtAgo, fmtInt, fmtUsd } from "../lib/format.ts";
import { ApiError } from "../lib/passkey-fetch.ts";
import {
  accountsByOwner,
  accountView,
  addableServices,
  addServiceLabel,
  adminConsentOf,
  capsChange,
  connectOutcome,
  grantNote,
  hasCalendarPicker,
  hasChannelPicker,
  hasConversationPicker,
  hasRepoPicker,
  hasSharedDrivePicker,
  hasSitePicker,
  factsUnavailable,
  lastRunText,
  ownerText,
  parseCaps,
  providerLabel,
  serviceLabel,
  type ConnectorAccountView,
  type ConnectorsReport,
} from "../lib/automation.ts";
import { ContactsDialog, DeleteDataDialog, DisconnectDialog } from "./ConnectionDialogs.tsx";
import { CalendarPicker } from "./ConnectionCalendars.tsx";
import { ChannelPicker, ConversationPicker } from "./ConnectionChannels.tsx";
import { RepoPicker } from "./ConnectionRepos.tsx";
import { SitePicker } from "./ConnectionSites.tsx";
import { SharedDrivePicker } from "./ConnectionSharedDrives.tsx";
import { DriveFolderPicker } from "./ConnectionDriveFolders.tsx";
import { ProviderPanel, providerKeyFieldId } from "./ConnectionProviders.tsx";
import { actionError, goToConsent } from "./connection-actions.ts";
import { WebhooksSection } from "./ConnectionWebhooks.tsx";
import { TelegramCard } from "./ConnectionTelegram.tsx";
import { EmailCard } from "./ConnectionEmail.tsx";
import { UnreadSourcesBanner } from "./ConnectionUnreadSources.tsx";
import { FactsPanel, FactsSummary, OnOffBadge } from "./ConnectionFacts.tsx";
import { KeepSettings } from "../components/KeepSettings.tsx";
import { HistoryRow, type HistoryCalls } from "../components/AccountHistory.tsx";
import { MailTiersRow } from "./ConnectionMailTiers.tsx";
import { PublicationsCard } from "./ConnectionPublications.tsx";
import { withReauth } from "../lib/passkey-ceremony.ts";
import { parseHash } from "../lib/route.ts";

type Flash = { ok: boolean; message: string };

const TABS = ["Accounts", "Add account", "Channels", "Your publications"] as const;
// A notification links to the tab that holds its fix: #connections/add, #connections/hooks.
const TAB_PARAMS: Record<string, number> = { add: 1, hooks: 2, publications: 3 };
function tabFromHash(hash: string): number | null {
  const param = parseHash(hash).param;
  return param !== null && Object.hasOwn(TAB_PARAMS, param) ? TAB_PARAMS[param]! : null;
}

/** An account that waits for the owner: a reconnect, held items or an error. Listed first. */
const needsYou = (a: ConnectorAccountView) => {
  const v = accountView(a);
  return v.canReconnect || v.attention.length > 0 || v.tone === "error";
};

const HISTORY_CALLS: HistoryCalls = {
  load: (id) => automationApi.history(id),
  count: (id, days) => automationApi.countOlder(id, days),
  save: (id, choice) => withReauth(() => automationApi.setHistory(id, choice)),
  errorText: actionError,
};

/** Every granted permission only reads: Google's "readonly" scopes, Microsoft's ".Read" ones. */
const readOnlyScopes = (scopes: string[]) => scopes.every((x) => /readonly|\.Read(\.|$)|:read$/i.test(x));
type Open = { kind: "disconnect" | "delete" | "contacts"; account: ConnectorAccountView } | null;

export function ConnectionsPage() {
  const [search, setSearch] = useState("");
  const searchId = useId();
  const q = useDebounced(search.trim(), 300);
  // Only the accounts that wait for the owner, wherever they fall in a long list.
  const [onlyWaiting, setOnlyWaiting] = useState(false);
  // The report's first read carries the providers, sources and apps; every read carries a page of accounts.
  const [meta, setMeta] = useState<ConnectorsReport | null>(null);
  const accounts = usePagedList<ConnectorAccountView>(async (cursor, limit) => {
    const r = onlyWaiting ? await automationApi.connectorsNeedingYou({ limit, cursor }) : await automationApi.connectors({ q, limit, cursor });
    // A search does not count the waiting accounts again: the last count stays.
    if (cursor === null) setMeta((prev) => ({ ...r, attention_total: r.attention_total ?? prev?.attention_total }));
    return { items: r.accounts, next: r.next_cursor ?? null };
  }, [q, onlyWaiting], { intervalMs: 60_000 });
  // While a search loads, the last list stays, and the search field with it: it must keep the cursor as someone types.
  const lastList = useRef(accounts.data);
  if (accounts.data !== null) lastList.current = accounts.data;
  const list = accounts.data ?? (accounts.status === "loading" ? lastList.current : null);
  const report: AsyncState<ConnectorsReport> = {
    ...accounts,
    data: meta !== null && list !== null ? { ...meta, accounts: list.items } : null,
  };
  // Small brains see the list as before; the search shows once there was more than one page, or a search is on.
  const long = useRef(false);
  if (accounts.hasMore) long.current = true;
  const searchable = long.current || q !== "";
  const waitingHere = report.data?.accounts.filter(needsYou).length ?? 0;
  const waiting = report.data?.attention_total ?? waitingHere;
  const [flash, setFlash] = useState<Flash | null>(null);
  const [open, setOpen] = useState<Open>(null);
  const [tab, setTab] = useState(() => tabFromHash(window.location.hash) ?? 0);
  // The page stays mounted when a link changes only the parameter.
  useEffect(() => {
    const onHash = () => {
      const next = tabFromHash(window.location.hash);
      if (next !== null) setTab(next);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  // "Enter the key again" opens Add account; its key field gets focus once that tab has rendered.
  const [focusKey, setFocusKey] = useState<string | null>(null);
  useEffect(() => {
    if (tab !== 1 || focusKey === null) return;
    const field = document.getElementById(focusKey);
    if (field === null) return;
    field.scrollIntoView({ block: "center" });
    field.focus();
    setFocusKey(null);
  }, [tab, focusKey, report.data]);
  // Once the brain reads through collections, each account's source shows its collection, Move… and Who can read.
  const overview = useAsync<CollectionsOverview>(() => collectionsApi.overview(), [], { enabled: meta?.access_model === "collections" });
  const coll = meta?.access_model === "collections" && overview.data?.model === "collections" && overview.data.known ? overview.data : null;

  // A finished connect lands here with its outcome in the query. Read it once,
  // then drop it so a reload does not announce it again.
  useEffect(() => {
    const outcome = connectOutcome(window.location.search);
    if (!outcome) return;
    setFlash(outcome);
    history.replaceState(null, "", `${window.location.pathname}${window.location.hash}`);
  }, []);

  const done = (message: string) => {
    setFlash({ ok: true, message });
    report.reload();
  };
  const failed = (e: unknown) => {
    setFlash({ ok: false, message: actionError(e) });
    // The held items changed since the page showed them: show the new number under the message.
    if (e instanceof ApiError && e.code === "stale_preview") report.reload();
  };

  return (
    <>
      <Tabs page label="Sources" titles={TABS} selected={tab} onSelect={setTab}>
      <div className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">
            Sources{" "}
            <InfoTip label="Sources">
              Memrain only reads them, never changes
              them. A new account stays idle until you turn its sync on. Disconnecting stops access but keeps what was already
              copied; deleting that is a separate step.
            </InfoTip>
          </h1>
          <PageIntro>Outside accounts Memrain reads from, such as your mail, calendar and drive.</PageIntro>
        </div>
      </div>

      <UnreadSourcesBanner />
      {flash && (
        <div className={flash.ok ? "notice" : "warning-bar"} role={flash.ok ? "status" : "alert"}>
          {flash.message}
          <button className="btn-link flash-dismiss" onClick={() => setFlash(null)}>Dismiss</button>
        </div>
      )}

        {tab <= 1 && (
          <Section state={report}>
            {(r) => (
              <>
                {!r.enabled && (
                  <div className="warning-bar" role="status">
                    {r.switch_on === true ? (
                      <>
                        Connected accounts are on, but the server cannot open its connector key, so nothing can connect yet.{" "}
                        <InfoTip label="Connector key">
                          {r.reason ? `${r.reason}. ` : ""}The key is set on the server by whoever runs it. Sync switches, held
                          items and deleting an account's data still work.
                        </InfoTip>
                      </>
                    ) : (
                      <>
                        Connected accounts are off.{" "}
                        <InfoTip label="Connected accounts off">
                          While they are off, nothing connects, reconnects or syncs. Sync switches, held items and deleting an
                          account's data still work.
                        </InfoTip>
                        <TurnOnSetting settingKey="MEMRAIN_CONNECTORS_ENABLED" label="Turn on connected accounts" />
                      </>
                    )}
                  </div>
                )}
                {tab === 0 ? (
                  <section className="panel">
                    {searchable && !onlyWaiting && (
                      <div className="field">
                        <label htmlFor={searchId}>Find an account by address, member or source</label>
                        <input id={searchId} type="search" value={search} autoComplete="off" spellCheck={false} onChange={(e) => setSearch(e.target.value)} />
                      </div>
                    )}
                    {(waiting > 0 || onlyWaiting) && (
                      <div className="warning-bar bar-row" role="status">
                        <span>
                          {waiting === 1 ? "1 account needs you" : `${fmtInt(waiting)} accounts need you`}
                          {onlyWaiting ? ". Showing only these." : waiting > waitingHere ? "." : ": listed first."}
                        </span>
                        {(onlyWaiting || waiting > waitingHere) && (
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setOnlyWaiting(!onlyWaiting)}>
                            {onlyWaiting ? "Show all accounts" : "Show them"}
                          </button>
                        )}
                      </div>
                    )}
                    {r.accounts.length === 0 ? (
                      <div className="empty-note">
                        {onlyWaiting ? "Nothing needs you now." : q !== "" ? "No account matches that search." : (
                          <>
                            No accounts yet. Nothing is read until you switch an account's sync on.{" "}
                            <button type="button" className="btn-link" onClick={() => setTab(1)}>Add an account</button>
                          </>
                        )}
                      </div>
                    ) : (
                      // A group with an account that needs you comes first, then its rows with attention first.
                      accountsByOwner(r.accounts).sort((x, y) => Number(y.accounts.some(needsYou)) - Number(x.accounts.some(needsYou))).map((g, _i, all) => (
                        <div key={g.key} className="account-group">
                          {all.length > 1 && <h3 className="panel-title">{g.accounts[0]!.member_id === null ? "Your accounts" : `Connected by ${g.owner}`}</h3>}
                          <ul className="account-list">
                            {[...g.accounts].sort((x, y) => Number(needsYou(y)) - Number(needsYou(x))).map((a) => (
                              <AccountRow
                                key={a.id}
                                account={a}
                                grouped={all.length > 1}
                                connectorsOn={r.enabled}
                                keyBased={r.providers.some((p) => p.id === a.provider && p.auth === "api_key")}
                                onOpen={(kind) => setOpen({ kind, account: a })}
                                onDone={done}
                                onError={failed}
                                onAddAccount={(field) => { setFocusKey(field); setTab(1); }}
                                collections={coll}
                                onPlaced={(m) => { done(m); overview.reload(); }}
                              />
                            ))}
                          </ul>
                        </div>
                      ))
                    )}
                    {accounts.hasMore && (
                      <button className="btn btn-secondary btn-sm" disabled={accounts.loadingMore} onClick={accounts.loadMore}>
                        {accounts.loadingMore ? "Loading…" : "Load more"}
                      </button>
                    )}
                  </section>
                ) : r.providers.length === 0 ? (
                  <section className="panel">
                    <div className="empty-note">No connector providers are installed on this server yet.</div>
                  </section>
                ) : (
                  r.providers.map((p) => (
                    <ProviderPanel
                      key={p.id}
                      provider={p}
                      sources={r.sources}
                      accounts={r.accounts}
                      client={r.clients.find((c) => c.provider === p.id) ?? null}
                      adminConsent={adminConsentOf(r, p.id)}
                      connectorsOn={r.enabled}
                      refresh={report}
                      {...(r.access_model === "collections" ? { collections: r.collections ?? [] } : {})}
                      onDone={done}
                      onError={failed}
                    />
                  ))
                )}
              </>
            )}
          </Section>
        )}
        {tab === 0 && <KeepSettings />}
        {tab === 2 && (
          <>
            <p className="muted small mb-4">Slack, Teams and Google Chat channels are on <a href="#notifications">Notifications</a>.</p>
            <TelegramCard onDone={done} onError={failed} />
            <EmailCard onDone={done} onError={failed} />
            <WebhooksSection onDone={done} onError={failed} />
          </>
        )}
        {tab === 3 && <PublicationsCard />}
      </Tabs>

      {open?.kind === "disconnect" && (
        <DisconnectDialog
          account={open.account}
          canRevoke={report.data?.providers.find((p) => p.id === open.account.provider)?.can_revoke ?? true}
          onClose={() => setOpen(null)}
          onDone={(message) => { setOpen(null); done(message); }}
          onChanged={report.reload}
        />
      )}
      {open?.kind === "contacts" && (
        <ContactsDialog account={open.account} onClose={() => setOpen(null)} onDone={(message) => { setOpen(null); done(message); }} />
      )}
      {open?.kind === "delete" && (
        <DeleteDataDialog
          account={open.account}
          initialName=""
          onClose={() => setOpen(null)}
          onDone={(message) => { setOpen(null); done(message); }}
        />
      )}
    </>
  );
}

function AccountRow({ account: a, grouped, connectorsOn, keyBased, onOpen, onDone, onError, onAddAccount, collections, onPlaced }: {
  account: ConnectorAccountView;
  /** The list shows owner headings, so the row needs no owner chip. */
  grouped: boolean;
  connectorsOn: boolean;
  /** An API-key provider: a reconnect is the key saved again, not a consent page. */
  keyBased: boolean;
  onOpen: (kind: "disconnect" | "delete" | "contacts") => void;
  onDone: (message: string) => void;
  onError: (e: unknown) => void;
  /** Opens the Add account tab, where a key is saved again, and focuses that field. */
  onAddAccount: (fieldId: string) => void;
  collections: CollectionsOverview | null;
  onPlaced: (message: string) => void;
}) {
  const now = useNow(30_000);
  // An account another member connected is not reconnected or re-picked here: what it reads stays as that member left it.
  const memberOwned = a.member_id !== null;
  const view = accountView(a);
  const [busy, setBusy] = useState(false);
  const [askDeletes, setAskDeletes] = useState(false);
  // Details and every action except a reconnect wait behind Manage, so a long list stays one line per account.
  const [manage, setManage] = useState(false);
  const panelId = useId();
  const [picking, setPicking] = useState(false);
  const pickerId = useId();
  const [pickingSites, setPickingSites] = useState(false);
  const sitesId = useId();
  const [pickingDrives, setPickingDrives] = useState(false);
  const drivesId = useId();
  const [pickingFolders, setPickingFolders] = useState(false);
  const foldersId = useId();
  const reconnectNotice = a.notices.find((n) => n.kind === "needs_reconnect");
  const grant = grantNote(a, now);
  const canPick = !memberOwned && hasCalendarPicker(a, connectorsOn);
  const canPickChannels = !memberOwned && hasChannelPicker(a, connectorsOn);
  const canPickConversations = !memberOwned && hasConversationPicker(a, connectorsOn);
  const canPickSites = !memberOwned && hasSitePicker(a, connectorsOn);
  const addable = memberOwned ? [] : addableServices(a, connectorsOn);
  const canPickDrives = !memberOwned && hasSharedDrivePicker(a, connectorsOn);
  const canPickRepos = hasRepoPicker(a, connectorsOn);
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
  const confirmDeletes = () => run(async () => {
    setAskDeletes(false);
    const r = await automationApi.confirmDeletes(a.id, a.held_deletes);
    return `Confirmed: ${fmtInt(r.confirmed)} items gone upstream are deleted on the next sync.`;
  });
  const keepDeletes = () => run(async () => {
    const r = await automationApi.rejectDeletes(a.id, a.held_deletes);
    return `Kept ${fmtInt(r.kept)} items. A later sync asks again only if they are still gone.`;
  });
  const retryHeld = () => run(async () => {
    const r = await automationApi.retryHeld(a.id);
    return `${fmtInt(r.retried)} held ${r.retried === 1 ? "item" : "items"} will be tried again on the next sync.`;
  });

  return (
    <li className="account-row" aria-busy={busy}>
      <div className="account-head">
        <span className={`dot dot-${view.tone}`} aria-hidden="true" />
        <span className="account-name mono">{a.account_label}</span>
        <span className="account-state">{view.label}</span>
        {memberOwned && !grouped && <span className="chip">{ownerText(a)}</span>}
        <span className="muted small">{accountKind(providerLabel(a.provider), a.services.map((s) => serviceLabel(a.provider, s)))}</span>
        {collections && <SourceCollection sourceId={a.source_id} label={a.account_label} view={collections} onChanged={onPlaced} />}
        {(Number(a.spend_cap_usd_daily) === 0 || a.item_cap_daily === 0) && <OnOffBadge on={false} text="Sync held: a limit is 0" />}
        <span className="muted small account-synced">{a.last_success_at ? `synced ${fmtAgo(a.last_success_at, now)}` : "never synced"}</span>
        <span className="account-quick">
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
        </span>
      </div>

      {view.canReconnect && keyBased && (
        <div className="account-attention warning-bar">
          <span>
            {reconnectNotice?.detail ?? `${name} no longer accepts the stored key.`} Sync is paused and nothing was deleted.
            Save the current {name} key again under Add account, into <span className="mono">{a.source_id}</span>; sync picks up
            where it stopped.
          </span>
        </div>
      )}
      {view.canReconnect && !keyBased && (
        <div className="account-attention warning-bar">
          <span>
            {grant?.warn ? grant.text : reconnectNotice?.detail ?? "The provider no longer accepts the stored access."} Sync is
            paused and nothing was deleted; {memberOwned ? `only ${ownerText(a)} can reconnect it.` : "reconnecting picks up where it stopped."}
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
      {a.held_deletes > 0 && (
        <div className="account-attention warning-bar">
          <span>
            {view.attention.find((t) => t.includes("deletion"))}: one sync run wanted to delete more than the safety limit allows.
            Nothing is deleted until you choose.
          </span>
          <span className="attention-actions">
            <button className="btn btn-danger btn-sm" disabled={busy} onClick={() => setAskDeletes(true)}>Delete the {a.held_deletes} items</button>
            <button className="btn btn-secondary btn-sm" disabled={busy} onClick={keepDeletes}>Keep them</button>
          </span>
        </div>
      )}
      {a.held_items > 0 && (
        <div className="account-attention warning-bar">
          <span>{view.attention.find((t) => t.includes("item"))}: they failed or were too large to store.</span>
          <span className="attention-actions">
            <button className="btn btn-secondary btn-sm" disabled={busy} onClick={retryHeld}>Retry held items</button>
          </span>
        </div>
      )}

      {manage && (
        <div className="account-panel" id={panelId}>
          <dl className="kv account-meta">
            <dt>Last sync</dt><dd>{a.last_success_at ? fmtAgo(a.last_success_at, now) : "never"}</dd>
            <dt>Last run</dt>
            <dd>
              <span>{lastRunText(a.last_run)}</span>
              {a.last_run && <span className="muted"> · {fmtAgo(a.last_run.at, now)}</span>}
            </dd>
            {grant && !grant.warn && <><dt>Access ends</dt><dd>{grant.text}</dd></>}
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
            <HistoryRow
              account={{ ...a, label: a.account_label }}
              calls={HISTORY_CALLS}
              locked={a.member_id === null ? null : "A member connected this account, so only they can change it."}
              onSaved={onDone}
            />
            <MailTiersRow account={a} onSaved={onDone} />
            <dt>Saved in</dt><dd>source <span className="mono">{a.source_id}</span></dd>
            <dt>Permissions</dt>
            <dd>
              {a.credential === null ? "none stored" : a.credential.scopes.length === 0 ? "none" : (
                <details className="account-scopes">
                  <summary>{readOnlyScopes(a.credential.scopes) ? "Read-only" : `${a.credential.scopes.length} permissions`}</summary>
                  <span className="mono">{a.credential.scopes.join(" ")}</span>
                </details>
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
            {canPick && (
              <button
                className="btn btn-secondary btn-sm"
                disabled={busy}
                aria-expanded={picking}
                aria-controls={picking ? pickerId : undefined}
                aria-label={`Choose calendars for ${a.account_label}`}
                onClick={() => setPicking(!picking)}
              >
                Calendars
              </button>
            )}
            {canPickChannels && (
              <button
                className="btn btn-secondary btn-sm"
                disabled={busy}
                aria-expanded={picking}
                aria-controls={picking ? pickerId : undefined}
                aria-label={`Choose channels for ${a.account_label}`}
                onClick={() => setPicking(!picking)}
              >
                Channels
              </button>
            )}
            {canPickConversations && (
              <button
                className="btn btn-secondary btn-sm"
                disabled={busy}
                aria-expanded={picking}
                aria-controls={picking ? pickerId : undefined}
                aria-label={`Choose Slack conversations for ${a.account_label}`}
                onClick={() => setPicking(!picking)}
              >
                Conversations
              </button>
            )}
            {canPickRepos && (
              <button
                className="btn btn-secondary btn-sm"
                disabled={busy}
                aria-expanded={picking}
                aria-controls={picking ? pickerId : undefined}
                aria-label={`Choose repositories for ${a.account_label}`}
                onClick={() => setPicking(!picking)}
              >
                Repositories
              </button>
            )}
            {canPickSites && (
              <button
                className="btn btn-secondary btn-sm"
                disabled={busy}
                aria-expanded={pickingSites}
                aria-controls={pickingSites ? sitesId : undefined}
                aria-label={`Choose SharePoint sites for ${a.account_label}`}
                onClick={() => setPickingSites(!pickingSites)}
              >
                SharePoint sites
              </button>
            )}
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
            {canPickDrives && (
              <button
                className="btn btn-secondary btn-sm"
                disabled={busy}
                aria-expanded={pickingDrives}
                aria-controls={pickingDrives ? drivesId : undefined}
                aria-label={`Choose shared drives for ${a.account_label}`}
                onClick={() => setPickingDrives(!pickingDrives)}
              >
                Shared drives
              </button>
            )}
            {canPickDrives && (
              <button
                className="btn btn-secondary btn-sm"
                disabled={busy}
                aria-expanded={pickingFolders}
                aria-controls={pickingFolders ? foldersId : undefined}
                aria-label={`Choose folders not to index for ${a.account_label}`}
                onClick={() => setPickingFolders(!pickingFolders)}
              >
                Folders
              </button>
            )}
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

          {canPick && picking && (
            <CalendarPicker
              account={a}
              id={pickerId}
              onClose={() => setPicking(false)}
              onSaved={(message) => { setPicking(false); onDone(message); }}
            />
          )}

          {canPickConversations && picking && (
            <ConversationPicker
              account={a}
              id={pickerId}
              onClose={() => setPicking(false)}
              onSaved={(message) => { setPicking(false); onDone(message); }}
            />
          )}

          {canPickRepos && picking && (
            <RepoPicker
              account={a}
              id={pickerId}
              onClose={() => setPicking(false)}
              onSaved={(message) => { setPicking(false); onDone(message); }}
            />
          )}

          {canPickChannels && picking && (
            <ChannelPicker
              account={a}
              id={pickerId}
              onClose={() => setPicking(false)}
              onSaved={(message) => { setPicking(false); onDone(message); }}
            />
          )}

          {canPickSites && pickingSites && (
            <SitePicker
              account={a}
              id={sitesId}
              onClose={() => setPickingSites(false)}
              onSaved={(message) => { setPickingSites(false); onDone(message); }}
            />
          )}

          {canPickDrives && pickingDrives && (
            <SharedDrivePicker
              account={a}
              id={drivesId}
              onClose={() => setPickingDrives(false)}
              onSaved={(message) => { setPickingDrives(false); onDone(message); }}
            />
          )}

          {canPickDrives && pickingFolders && (
            <DriveFolderPicker
              account={a}
              id={foldersId}
              onClose={() => setPickingFolders(false)}
              onSaved={(message) => { setPickingFolders(false); onDone(message); }}
            />
          )}

        </div>
      )}

      {askDeletes && (
        <Dialog title={`Delete ${a.held_deletes} items from ${a.account_label}?`} onClose={() => setAskDeletes(false)}>
          <p className="dialog-text">
            {providerLabel(a.provider)} no longer has them, or they aged out of the retention window. The next sync deletes their pages, chunks, vectors and facts for
            good and keeps a receipt without their text.
          </p>
          <div className="dialog-actions">
            <button className="btn btn-secondary" onClick={() => setAskDeletes(false)}>Cancel</button>
            <button className="btn btn-danger" disabled={busy} onClick={confirmDeletes}>Delete {a.held_deletes} items</button>
          </div>
        </Dialog>
      )}
    </li>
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
