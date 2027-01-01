import { useState, useEffect, useCallback } from "react";
import { LoginPage } from "./pages/Login";
import { OverviewPage } from "./pages/Overview.tsx";
import { StatusPage } from "./pages/Status.tsx";
import { OfficePage } from "./pages/Office.tsx";
import { AskPage } from "./pages/Ask.tsx";
import { SearchPage } from "./library/Search.tsx";
import { MeetingsPage } from "./library/Meetings.tsx";
import { PagesPage } from "./library/Pages.tsx";
import { PageViewPage } from "./library/PageView.tsx";
import { EntityPage } from "./library/Entity.tsx";
import { GraphPage } from "./library/Graph.tsx";
import { TimelinePage } from "./library/Timeline.tsx";
import { SpendPage } from "./pages/Spend.tsx";
import { AgentsPage } from "./pages/Agents";
import { AgentRulesPage } from "./pages/AgentRules.tsx";
import { RequestLogPage } from "./pages/RequestLog";
import { PredictionsPage } from "./pages/Predictions.tsx";
import { GlossaryPage } from "./pages/Glossary.tsx";
import { ServicesPage } from "./pages/Services.tsx";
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
import { MySettingsPage } from "./pages/MySettings.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { AppShell, SearchIcon } from "./components/AppShell.tsx";
import { ConfirmItIsYou } from "./components/ConfirmItIsYou.tsx";
import { PageTabs } from "./components/PageTabs.tsx";
import { useConfirm } from "./components/Confirm.tsx";
import { PendingConsent } from "./components/PendingConsent.tsx";
import { api, passkeyApi } from "./api";
import type { AuthEvent } from "./api";
import type { NotificationSummary } from "./admin-types.ts";
import { useAsync } from "./hooks.ts";
import { badgeText } from "./lib/notifications.ts";
import { eventLabel, isPreAuthRoute, listOf } from "./lib/passkey.ts";
import { buildHash, parseHash } from "./lib/route.ts";
import { adminSession, takeReturn, toSignIn } from "./lib/return-to.ts";
import { DigestItemPage } from "./pages/DigestItem.tsx";
import { PromisesPage } from "./pages/Promises.tsx";
import type { Route, RouteName } from "./lib/route.ts";
import { NAV, navPlace } from "./lib/nav.ts";
import type { PendingApproval } from "./lib/consent.ts";
import { fmtTime } from "./lib/format.ts";
import { FEATURE_TEXT } from "./lib/feature-text.ts";
import { featureHref } from "./lib/features.ts";

/** The page list with how many pages of each type there are; without the numbers a type is typed in. */
function CountedPages({ only }: { only: string | null }) {
  const numbers = useAsync((signal) => api.numbers(signal), []);
  return <PagesPage only={only} numbers={numbers.data ?? (numbers.error == null ? null : undefined)} />;
}

function isTypingTarget(el: Element | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  return el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
}

function currentRoute(): Route {
  return parseHash(window.location.hash);
}

function CountBadge({ text, of }: { text: string; of: string }) {
  if (text === "") return null;
  return <><span className="badge badge-write nav-badge" aria-hidden="true">{text}</span><span className="sr-only">{text} {of}</span></>;
}

const NAV_GROUPS = [...new Set(NAV.map((i) => i.group))].map((g) => [g, NAV.filter((i) => i.group === g)] as const);

export function App() {
  const [route, setRoute] = useState<Route>(currentRoute);
  useEffect(() => {
    const onHash = () => {
      setRoute(currentRoute());
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const page = route.name;
  const [pending, setPending] = useState<PendingApproval | null>(null);
  const [pendingSource, setPendingSource] = useState("");
  const [pendingError, setPendingError] = useState("");
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [notices, setNotices] = useState<AuthEvent[]>([]);
  const [confirmUi, ask] = useConfirm();
  const signedIn = !isPreAuthRoute(page);
  const notificationSummary = useAsync<NotificationSummary>(
    (signal) => api.notificationSummary(signal), [], { intervalMs: 60_000, enabled: signedIn },
  );
  const unreadBadge = badgeText(notificationSummary.data);
  const place = navPlace(page);
  const badges: Partial<Record<RouteName, { text: string; of: string }>> = { notifications: { text: unreadBadge, of: "new" } };
  // A session that ends while a page is open is confirmed again over that page, so what was typed stays.
  const [expired, setExpired] = useState(false);
  const opened = notificationSummary.data !== null;
  useEffect(() => {
    adminSession.ended = opened && signedIn ? () => setExpired(true) : toSignIn;
    return () => { adminSession.ended = toSignIn; };
  }, [opened, signedIn]);

  useEffect(() => {
    if (isPreAuthRoute(page)) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      } else if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey && !isTypingTarget(document.activeElement)) {
        e.preventDefault();
        setPaletteOpen(true);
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
      .then((r: PendingApproval) => {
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
        .then((r: PendingApproval) => {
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
        if (await ask({
          title: "You may still be signed in",
          body: "Sign-out did not finish. Check your connection and try again.",
          action: "Try again",
        })) await handleSignOut();
        return;
      }
    }
    navigate("login");
  };

  return (
    <>
    {confirmUi}
    {expired && <ConfirmItIsYou onDone={() => setExpired(false)} onOther={() => { setExpired(false); toSignIn(); }} />}
    <AppShell
      home="#overview"
      topbarAction={<button className="icon-btn" aria-label="Search Memrain" onClick={() => setPaletteOpen(true)}><SearchIcon /></button>}
      sidebarAction={
        <button className="kbd-hint" onClick={() => setPaletteOpen(true)} aria-label="Open the command palette" title="Jump to a page">
          <kbd>⌘K</kbd>
        </button>
      }
      nav={NAV_GROUPS.map(([group, items]) => (
        <div key={group} className="nav-group" role="group" aria-label={group}>
          <span className="nav-title" aria-hidden="true">{group}</span>
          {items.map((item) => {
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
                {item.tabs.map((t) => badges[t.name] && <CountBadge key={t.name} {...badges[t.name]!} />)}
              </a>
            );
          })}
        </div>
      ))}
      foot={
        <>
          <a className="nav-item" href="#glossary" aria-current={page === "glossary" ? "page" : undefined}>Glossary</a>
          <button onClick={() => void handleSignOut()} className="btn btn-secondary w-full">Sign out</button>
        </>
      }
    >
        {pending && (
          <PendingConsent pending={pending} source={pendingSource} onSource={setPendingSource} error={pendingError}
            onAllow={() => void confirmResume()} onDismiss={() => void dismissResume()} />
        )}
        {notices.length > 0 && (
          <div className="security-banner" role="status">
            {notices.map((n) => (
              <div key={String(n.id)}>
                {eventLabel(n.event)} on {fmtTime(n.at)}. Not you?{" "}
                <a href="#security">Open Security.</a>
                {n.ackable === false && (
                  <span className="muted"> Only another of your devices, or the person who runs the server, can dismiss this.</span>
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
          <PageTabs item={place.item} open={place.tab} count={(t) => badges[t.name] && <CountBadge {...badges[t.name]!} />} />
        )}
        {(page === "overview" || page === "setup") && <OverviewPage setup={page === "setup"} />}
        {page === "activity" && <StatusPage />}
        {page === "ask" && <AskPage threadId={route.param} />}
        {page === "office" && <OfficePage />}
        {page === "search" && <SearchPage query={route.param}><p className="muted small">For apps, how well a search looks is set under <a href={featureHref("search-mode")}>{FEATURE_TEXT["search-mode"].name}</a> on Features.</p></SearchPage>}
        {page === "meetings" && <MeetingsPage />}
        {page === "pages" && <CountedPages key={route.param} only={route.param} />}
        {page === "page" && <PageViewPage slug={route.param} quote={route.quote ?? null} />}
        {page === "entity" && <EntityPage slug={route.param} />}
        {page === "graph" && <GraphPage slug={route.param} />}
        {page === "timeline" && <TimelinePage param={route.param} />}
        {page === "spend" && <SpendPage />}
        {page === "agents" && <AgentsPage />}
        {page === "agent-rules" && <AgentRulesPage param={route.param} />}
        {page === "log" && <RequestLogPage />}
        {page === "predictions" && <PredictionsPage param={route.param} />}
        {page === "glossary" && <GlossaryPage term={route.param} />}
        {page === "security" && <SecurityPage />}
        {page === "notifications" && <NotificationsPage param={route.param} onChange={notificationSummary.reload} />}
        {page === "labelling" && <LabellingPage />}
        {page === "connections" && <ConnectionsPage />}
        {(page === "autonomy" || page === "jobs") && <AutonomyPage jobs={page === "jobs" ? { kind: route.param } : null} />}
        {page === "services" && <ServicesPage />}
        {page === "approvals" && <ApprovalsPage />}
        {page === "access" && <AccessPage />}
        {page === "collections" && <CollectionsPage start={route.param} />}
        {page === "me" && <MySettingsPage />}
        {page === "features" && <FeaturesPage param={route.param} />}
        {page === "digest" && <DigestItemPage param={route.param} />}
        {page === "promises" && <PromisesPage param={route.param} />}
        {page === "settings" && <SettingsPage key={route.param ?? ""} param={route.param} />}
    </AppShell>
    <CommandPalette open={paletteOpen} onClose={closePalette} />
    </>
  );
}
