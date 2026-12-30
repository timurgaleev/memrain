import { useEffect, useId, useRef, useState } from "react";
import { automationApi } from "../api-automation.ts";
import { useAsync, useDebounced, usePagedList, type AsyncState } from "../hooks.ts";
import { collectionsApi, type CollectionsOverview } from "../api-collections.ts";
import { Section } from "../components/Tile.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { TurnOnSetting } from "../components/TurnOnSetting.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { Tabs } from "../components/Tabs.tsx";
import { fmtInt } from "../lib/format.ts";
import { accountView, adminConsentOf, connectOutcome, type ConnectorAccountView, type ConnectorsReport } from "../lib/automation.ts";
import { DeleteDataDialog } from "../components/account/DeleteDataDialog.tsx";
import { ContactsDialog, DisconnectDialog } from "./ConnectionDialogs.tsx";
import { AccountEntry } from "./ConnectionAccount.tsx";
import { ProviderPanel, ProviderSettings } from "./ConnectionProviders.tsx";
import { actionError, kindOf, OWNER_CALLS, picked } from "./connection-actions.ts";
import { ACCOUNT_TABS, tabFromParam, type AccountTab } from "./connection-shared.ts";
import { UnreadSourcesBanner } from "./ConnectionUnreadSources.tsx";
import { KeepSettings } from "../components/KeepSettings.tsx";
import { PrivateSendersCard } from "../components/PrivateSendersCard.tsx";
import { PublicationsCard } from "./ConnectionPublications.tsx";
import { parseHash } from "../lib/route.ts";

type Flash = { ok: boolean; message: string };

/** An account that waits for you: a reconnect, held items or an error. Listed first. */
const needsYou = (a: ConnectorAccountView) => {
  const v = accountView(a);
  return v.canReconnect || v.attention.length > 0 || v.tone === "error";
};

const INTRO: Record<AccountTab, string> = {
  all: "Outside accounts Memrain reads from, such as mail, calendars and drives.",
  add: "Pick a service, say where to save what it brings in, then connect.",
  providers: "Your own sign-in apps, and the approval a Microsoft administrator gives once.",
  retention: "Which mail no AI feature reads, and how long Memrain keeps what it copied.",
  publications: "Feeds of what you publish, saved as pages.",
};

type Open = { kind: "disconnect" | "delete" | "contacts"; account: ConnectorAccountView } | null;

export function ConnectionsPage() {
  const [search, setSearch] = useState("");
  const searchId = useId();
  const q = useDebounced(search.trim(), 300);
  // Only the accounts that wait for you, wherever they fall in a long list.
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
  // A short list needs no search; it shows once there was more than one page, or a search is on.
  const long = useRef(false);
  if (accounts.hasMore) long.current = true;
  const searchable = long.current || q !== "";
  const waitingHere = report.data?.accounts.filter(needsYou).length ?? 0;
  const waiting = report.data?.attention_total ?? waitingHere;
  const [flash, setFlash] = useState<Flash | null>(null);
  const [open, setOpen] = useState<Open>(null);
  const [tab, setTab] = useState<AccountTab>(() => tabFromParam(parseHash(window.location.hash).param) ?? "all");
  // The page stays mounted when a link changes only the parameter.
  useEffect(() => {
    const onHash = () => {
      const route = parseHash(window.location.hash);
      const next = route.name === "connections" ? tabFromParam(route.param) : null;
      if (next !== null) setTab(next);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  // "Enter the key again" opens the tab that adds an account; its key field gets focus once that tab has rendered.
  const [focusKey, setFocusKey] = useState<string | null>(null);
  useEffect(() => {
    if (tab !== "add" || focusKey === null) return;
    const field = document.getElementById(focusKey);
    if (field === null) return;
    field.scrollIntoView({ block: "center" });
    field.focus();
    setFocusKey(null);
  }, [tab, focusKey, report.data]);
  // Once access goes through collections, each account says who can read what it saves.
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
  const failed = (e: unknown) => setFlash({ ok: false, message: actionError(e) });

  return (
    <>
      <Tabs page label="Connected accounts" titles={ACCOUNT_TABS.map((t) => t.title)} selected={ACCOUNT_TABS.findIndex((t) => t.id === tab)} onSelect={(i) => setTab(ACCOUNT_TABS[i]!.id)}>
      <div className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">
            Connected accounts{" "}
            <InfoTip label="Connected accounts">
              Memrain only reads them, never changes them. A new account stays idle until you turn its sync on. Disconnecting stops
              access but keeps what was already copied; deleting that is a separate step.
            </InfoTip>
          </h1>
          <PageIntro>{INTRO[tab]}</PageIntro>
        </div>
      </div>

      <UnreadSourcesBanner />
      {flash && (
        <div className={flash.ok ? "notice" : "warning-bar"} role={flash.ok ? "status" : "alert"}>
          {flash.message}
          <button className="btn-link flash-dismiss" onClick={() => setFlash(null)}>Dismiss</button>
        </div>
      )}

        {(tab === "all" || tab === "add" || tab === "providers") && (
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
                {tab === "all" ? (
                  <section className="panel">
                    {searchable && !onlyWaiting && (
                      <div className="field">
                        <label htmlFor={searchId}>Find an account by address or source</label>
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
                            <button type="button" className="btn-link" onClick={() => setTab("add")}>Add an account</button>.
                          </>
                        )}
                      </div>
                    ) : (
                      <div className="table-wrap">
                        <table className="stack-table">
                          <thead>
                            <tr>
                              <th scope="col">Account</th>
                              <th scope="col">State</th>
                              <th scope="col">Last sync</th>
                              <th scope="col">Daily limits</th>
                              {coll && <th scope="col">Who can read</th>}
                              <th scope="col"><span className="sr-only">Actions</span></th>
                            </tr>
                          </thead>
                          {/* What needs you comes first; the server's order holds otherwise. */}
                          {[...r.accounts].sort((x, y) => Number(needsYou(y)) - Number(needsYou(x))).map((a: ConnectorAccountView) => (
                            <AccountEntry
                              key={a.id}
                              account={a}
                              columns={coll ? 6 : 5}
                              connectorsOn={r.enabled}
                              keyBased={r.providers.some((p) => p.id === a.provider && p.auth === "api_key")}
                              onOpen={(kind) => setOpen({ kind, account: a })}
                              onDone={done}
                              onError={failed}
                              onAddAccount={(field) => { setFocusKey(field); setTab("add"); }}
                              collections={coll}
                              onPlaced={(m) => { done(m); overview.reload(); }}
                            />
                          ))}
                        </table>
                      </div>
                    )}
                    {accounts.hasMore && (
                      <button className="btn btn-secondary btn-sm" disabled={accounts.loadingMore} onClick={accounts.loadMore}>
                        {accounts.loadingMore ? "Loading…" : "Load more"}
                      </button>
                    )}
                  </section>
                ) : r.providers.length === 0 ? (
                  <section className="panel">
                    <div className="empty-note">This server has nothing to connect to yet. Whoever runs it can add that.</div>
                  </section>
                ) : tab === "providers" ? (
                  r.providers.filter((p) => p.auth === "oauth").map((p) => (
                    <ProviderSettings
                      key={p.id}
                      provider={p}
                      client={r.clients.find((c) => c.provider === p.id) ?? null}
                      adminConsent={adminConsentOf(r, p.id)}
                      connectorsOn={r.enabled}
                      onDone={done}
                      onError={failed}
                    />
                  ))
                ) : (
                  r.providers.map((p) => (
                    <ProviderPanel
                      key={p.id}
                      provider={p}
                      sources={r.sources}
                      accounts={r.accounts}
                      client={r.clients.find((c) => c.provider === p.id) ?? null}
                      onProviders={() => setTab("providers")}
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
        {tab === "retention" && <><PrivateSendersCard /><KeepSettings /></>}
        {tab === "publications" && <PublicationsCard />}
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
          account={picked(open.account)}
          kind={kindOf(open.account)}
          calls={OWNER_CALLS}
          onClose={() => setOpen(null)}
          onDone={(message) => { setOpen(null); done(message); }}
        />
      )}
    </>
  );
}
