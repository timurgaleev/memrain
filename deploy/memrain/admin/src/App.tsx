import { useState, useEffect, useCallback, useId, useRef } from "react";
import { LoginPage } from "./pages/Login";
import { OverviewPage } from "./pages/Overview.tsx";
import { StatusPage } from "./pages/Status.tsx";
import { OfficePage } from "./pages/Office.tsx";
import { AskPage } from "./pages/Ask.tsx";
import { SearchPage } from "./pages/Search.tsx";
import { PagesPage } from "./pages/Pages.tsx";
import { PageViewPage } from "./pages/PageView.tsx";
import { EntityPage } from "./pages/Entity.tsx";
import { GraphPage } from "./pages/Graph.tsx";
import { TimelinePage } from "./pages/Timeline.tsx";
import { SpendPage } from "./pages/Spend.tsx";
import { AgentsPage } from "./pages/Agents";
import { RequestLogPage } from "./pages/RequestLog";
import { JobsWatchPage } from "./pages/JobsWatch";
import { CalibrationPage } from "./pages/Calibration";
import { GlossaryPage } from "./pages/Glossary.tsx";
import { SetupPage } from "./pages/Setup.tsx";
import { EnrollPage } from "./pages/Enroll.tsx";
import { SecurityPage } from "./pages/Security.tsx";
import { NotificationsPage } from "./pages/Notifications.tsx";
import { LabellingPage } from "./pages/Labelling.tsx";
import { ConnectionsPage } from "./pages/Connections.tsx";
import { AutonomyPage } from "./pages/Autonomy.tsx";
import { ApprovalsPage } from "./pages/Approvals.tsx";
import { AccessPage } from "./pages/Access.tsx";
import { CollectionsPage } from "./pages/Collections.tsx";
import { SettingsPage } from "./pages/Settings.tsx";
import { FeaturesPage } from "./pages/Features.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { api, passkeyApi } from "./api";
import type { AuthEvent } from "./api";
import type { NotificationSummary } from "./admin-types.ts";
import { useAsync } from "./hooks.ts";
import { badgeText } from "./lib/notifications.ts";
import { eventLabel, isPreAuthRoute, listOf } from "./lib/passkey.ts";
import { buildHash, parseHash } from "./lib/route.ts";
import { takeReturn } from "./lib/return-to.ts";
import { DigestItemPage } from "./pages/DigestItem.tsx";
import type { Route, RouteName } from "./lib/route.ts";
import { NAV, navPlace } from "./lib/nav.ts";

interface PendingResume {
  handle?: string;
  redirect_to: string | null;
  resource?: string | null;
  client_id?: string | null;
  client_name?: string | null;
  redirect_uri?: string | null;
  scope?: string | null;
  /** The client's write source; non-empty options = the owner may pick another (a client nobody configured yet). */
  source_choice?: { current: string | null; options: string[] } | null;
}

function isTypingTarget(el: Element | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  return el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
}

/** The origin a callback would deliver the code to — the part worth reading. */
function originOf(uri?: string | null): string | null {
  if (!uri) return null;
  try {
    return new URL(uri).origin;
  } catch {
    return uri;
  }
}

function currentRoute(): Route {
  return parseHash(window.location.hash);
}

function BrandMark() {
  // Rendered twice (topbar + sidebar); a shared mask id breaks when the topbar copy is display:none.
  const maskId = useId();
  return (
    <svg viewBox="0 0 64 64" width="22" height="22" aria-hidden="true" fill="none" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round">
      <mask id={maskId} maskUnits="userSpaceOnUse">
        <rect width="64" height="64" fill="white" />
        <path d="M27.76 36.92 42.34 22.34" stroke="black" strokeWidth="10" />
      </mask>
      <path mask={`url(#${maskId})`} className="brand-arc" d="M8 50V28a8 8 0 0 1 13.66-5.66l14.58 14.58" />
      <path className="brand-loop" d="M36.24 36.92a6 6 0 1 1-8.48 0l14.58-14.58A8 8 0 0 1 56 28v22" />
    </svg>
  );
}

function UnreadBadge({ text }: { text: string }) {
  if (text === "") return null;
  return <><span className="badge badge-write nav-badge" aria-hidden="true">{text}</span><span className="sr-only">{text} unread</span></>;
}

function MenuIcon() {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" className="icon">
      <path d="M3 5.5h14M3 10h14M3 14.5h14" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" className="icon">
      <circle cx="8.5" cy="8.5" r="5" />
      <path d="M12.3 12.3 17 17" />
    </svg>
  );
}

export function App() {
  const [route, setRoute] = useState<Route>(currentRoute);
  const page = route.name;
  const [pending, setPending] = useState<PendingResume | null>(null);
  const [pendingSource, setPendingSource] = useState("");
  const [pendingError, setPendingError] = useState("");
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [notices, setNotices] = useState<AuthEvent[]>([]);
  const signedIn = !isPreAuthRoute(page);
  const notificationSummary = useAsync<NotificationSummary>(
    (signal) => api.notificationSummary(signal), [], { intervalMs: 60_000, enabled: signedIn },
  );
  const unreadBadge = badgeText(notificationSummary.data);
  const place = navPlace(page);
  const subnavRef = useRef<HTMLElement>(null);
  // On a phone the tab row scrolls sideways: keep the open tab in view when a link lands on a later one.
  useEffect(() => {
    subnavRef.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [page]);

  useEffect(() => {
    const onHash = () => {
      setRoute(currentRoute());
      setDrawerOpen(false);
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    if (isPreAuthRoute(page)) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      } else if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey && !isTypingTarget(document.activeElement)) {
        e.preventDefault();
        setPaletteOpen(true);
      } else if (e.key === "Escape") {
        setDrawerOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [page]);

  const closePalette = useCallback(() => setPaletteOpen(false), []);

  // An OAuth connect that bounced here for sign-in leaves its /authorize target
  // parked server-side. It is never followed automatically — a cross-site page
  // can plant one — so it is shown as a confirmation naming who would receive
  // the credential.
  useEffect(() => {
    if (isPreAuthRoute(page)) return;
    api.pendingResume()
      .then((r: PendingResume) => {
        if (r?.redirect_to) { setPending(r); setPendingSource(r.source_choice?.current ?? ""); }
      })
      .catch(() => { /* not signed in — the panel appears after login */ });
  }, [page]);

  // Security notices (a passkey added, removed, or a copied one refused) are
  // read once per sign-in. passkeyFetch: a 401 or 503 here must not move the
  // page — pendingResume above already sends an expired session to sign-in.
  const loadNotices = useCallback(() => {
    passkeyApi.notices()
      .then((r) => setNotices(r.ok ? listOf<AuthEvent>(r.body, "notices") : []))
      .catch(() => setNotices([]));
  }, []);

  useEffect(() => {
    if (signedIn) loadNotices();
    else setNotices([]);
  }, [signedIn, loadNotices]);

  const ackNotices = async () => {
    await passkeyApi.ackNotices().catch(() => { /* refused rows stay listed */ });
    loadNotices();
  };

  const navigate = (name: RouteName) => {
    const r: Route = { name, param: null };
    window.location.hash = buildHash(r);
    setRoute(r);
  };

  if (page === "login") {
    return <LoginPage onLogin={() => { const back = takeReturn(); if (back !== null) window.location.hash = back; else navigate("overview"); }} />;
  }
  if (page === "enroll") {
    return <EnrollPage onDone={() => navigate("overview")} />;
  }

  // The click IS the consent: it mints a one-time approval bound to this
  // request, which /authorize demands on top of the session. The returned path
  // is server-validated to a local /authorize; the shape check keeps the
  // navigation same-origin regardless.
  const confirmResume = async () => {
    if (!pending?.handle) return;
    setPendingError("");
    try {
      // The handle names the request on screen: if the parked one changed since
      // it was rendered, the server refuses rather than approving the new one.
      const picks = pending.source_choice?.options ?? [];
      const chosen = picks.length > 0 && pendingSource !== (pending.source_choice?.current ?? "") ? pendingSource : undefined;
      const { redirect_to } = await api.approveResume(pending.handle, chosen) as { redirect_to?: string };
      if (redirect_to?.startsWith("/") && !redirect_to.startsWith("//")) window.location.assign(redirect_to);
      else setPendingError("The server returned no destination — start the connection again.");
    } catch (e) {
      // A refused approval must say so; the request it refused may still be
      // pending, so re-read it rather than leaving a stale panel on screen.
      setPendingError(e instanceof Error ? e.message : "Approval failed.");
      api.pendingResume()
        .then((r: PendingResume) => {
          setPending(r?.redirect_to ? r : null);
          setPendingSource(r?.source_choice?.current ?? "");
        })
        .catch(() => setPending(null));
    }
  };

  const dismissResume = async () => {
    setPending(null);
    setPendingError("");
    await api.dismissResume().catch(() => { /* the cookie expires on its own */ });
  };

  // Ends this browser's session only; "Sign out everywhere" is on the Security page.
  const handleSignOut = async () => {
    try {
      await api.signOut();
    } catch (e) {
      // 401: already signed out. Anything else may have left the session alive, so say so and stay.
      if (!(e instanceof Error && e.message === "Unauthorized")) {
        alert("Sign-out did not finish, so this browser may still be signed in. Check the connection and try again.");
        return;
      }
    }
    navigate("login");
  };

  return (
    <div className="app">
      <header className="topbar">
        <button className="icon-btn" aria-label="Open navigation" aria-expanded={drawerOpen} aria-controls="sidebar" onClick={() => setDrawerOpen(true)}>
          <MenuIcon />
        </button>
        <a className="topbar-logo" href="#overview"><BrandMark />memrain</a>
        <button className="icon-btn" aria-label="Search the brain" onClick={() => setPaletteOpen(true)}>
          <SearchIcon />
        </button>
      </header>
      {drawerOpen && <div className="drawer-backdrop" onClick={() => setDrawerOpen(false)} aria-hidden="true" />}
      <nav id="sidebar" className={`sidebar${drawerOpen ? " open" : ""}`} aria-label="Main">
        <div className="sidebar-logo">
          <span className="brand"><BrandMark />memrain</span>
          <button className="kbd-hint" onClick={() => setPaletteOpen(true)} aria-label="Open the command palette" title="Jump to a page">
            <kbd>⌘K</kbd>
          </button>
        </div>
        <div className="sidebar-nav">
          {NAV.map((item) => {
            const current = place?.item === item;
            return (
              <a
                key={item.label}
                href={buildHash({ name: item.tabs[0]!.name, param: null })}
                className={`nav-item ${current ? "active" : ""}`}
                // "page" only on the page the link opens; on another of its tabs the item is current, not the page.
                aria-current={current ? (place.tab === item.tabs[0] ? "page" : "true") : undefined}
              >
                <span className="nav-label">{item.label}</span>
                {item.label === "Activity" && <UnreadBadge text={unreadBadge} />}
              </a>
            );
          })}
        </div>
        <div className="sidebar-foot">
          <button onClick={() => void handleSignOut()} className="btn btn-secondary w-full text-xs">
            Sign out
          </button>
        </div>
      </nav>
      <main className="main">
        {pending && (
          <div className="consent-panel">
            <div className="strong mb-2">
              Send an authorization code to{" "}
              <span className="mono-inherit">
                {originOf(pending.redirect_uri) || "an unregistered callback"}
              </span>?
            </div>
            <div className="text-secondary">
              {/* The callback leads, because that is who actually receives the
                  credential; the name is client-supplied and can be anything. */}
              Requested by <span className="mono-inherit">
                {(pending.client_name || pending.client_id || "unknown client").slice(0, 60)}
              </span>
              {pending.scope ? `, granting "${pending.scope}"` : ""}
              {pending.resource ? `, for audience ${pending.resource}` : ""}. Full callback:{" "}
              <span className="mono-inherit break-all">
                {pending.redirect_uri}
              </span>. Continue only if you started this.
            </div>
            {pending.source_choice && (pending.source_choice.options.length > 0 ? (
              <div className="mt-3">
                <label htmlFor="consent-source" className="strong">Write source</label>{" "}
                <select id="consent-source" value={pendingSource} onChange={(e) => setPendingSource(e.target.value)}>
                  {pending.source_choice.options.map((id) => <option key={id} value={id}>{id}</option>)}
                </select>
                <div className="text-secondary">
                  This app writes to this source and reads it. You can change it later under Connect an app.
                </div>
              </div>
            ) : (
              <div className="mt-3 text-secondary">
                Write source: <span className="mono-inherit">{pending.source_choice.current ?? "not set"}</span>
              </div>
            ))}
            {pendingError && (
              <div className="mt-3 error-text">{pendingError}</div>
            )}
            <div className="mt-3 row">
              <button className="btn btn-primary" onClick={confirmResume}>Continue</button>
              <button className="btn btn-secondary" onClick={dismissResume}>Not now</button>
            </div>
          </div>
        )}
        {notices.length > 0 && (
          <div className="security-banner" role="status">
            {notices.map((n) => (
              <div key={String(n.id)}>
                {eventLabel(n.event)} on {new Date(n.at).toLocaleString()}. Not you?{" "}
                <a href="#security">Open Security.</a>
                {n.ackable === false && (
                  <span className="muted"> Only another of your devices or the operator can dismiss this.</span>
                )}
              </div>
            ))}
            {notices.some((n) => n.ackable !== false) && (
              <button className="btn btn-secondary btn-sm mt-2" onClick={ackNotices}>
                It was me, dismiss
              </button>
            )}
          </div>
        )}
        {place && place.item.tabs.length > 1 && (
          <nav className="subnav" aria-label={place.item.label} ref={subnavRef}>
            {place.item.tabs.map((t) => (
              <a
                key={t.name}
                href={buildHash({ name: t.name, param: null })}
                className={`subnav-item${t === place.tab ? " active" : ""}`}
                aria-current={t === place.tab ? "page" : undefined}
              >
                <span className="nav-label">{t.label}</span>
                {t.name === "notifications" && <UnreadBadge text={unreadBadge} />}
              </a>
            ))}
          </nav>
        )}
        {page === "overview" && <OverviewPage />}
        {page === "activity" && <StatusPage />}
        {page === "ask" && <AskPage threadId={route.param} />}
        {page === "office" && <OfficePage />}
        {page === "search" && <SearchPage query={route.param} />}
        {page === "pages" && <PagesPage />}
        {page === "page" && <PageViewPage slug={route.param} quote={route.quote ?? null} />}
        {page === "entity" && <EntityPage slug={route.param} />}
        {page === "graph" && <GraphPage slug={route.param} />}
        {page === "timeline" && <TimelinePage param={route.param} />}
        {page === "spend" && <SpendPage />}
        {page === "agents" && <AgentsPage />}
        {page === "log" && <RequestLogPage />}
        {page === "jobs" && <JobsWatchPage kind={route.param} />}
        {page === "calibration" && <CalibrationPage />}
        {page === "glossary" && <GlossaryPage term={route.param} />}
        {page === "setup" && <SetupPage />}
        {page === "security" && <SecurityPage />}
        {page === "notifications" && <NotificationsPage param={route.param} onChange={notificationSummary.reload} />}
        {page === "labelling" && <LabellingPage />}
        {page === "connections" && <ConnectionsPage />}
        {page === "autonomy" && <AutonomyPage />}
        {page === "approvals" && <ApprovalsPage />}
        {page === "access" && <AccessPage />}
        {page === "collections" && <CollectionsPage />}
        {page === "features" && <FeaturesPage />}
        {page === "digest" && <DigestItemPage param={route.param} />}
        {page === "settings" && <SettingsPage key={route.param ?? ""} param={route.param} />}
      </main>
      <CommandPalette open={paletteOpen} onClose={closePalette} />
    </div>
  );
}
