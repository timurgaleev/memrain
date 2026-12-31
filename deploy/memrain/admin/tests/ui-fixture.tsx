import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { PageViewPage } from "../src/library/PageView.tsx";
import { JobsWatchPage } from "../src/pages/JobsWatch.tsx";
import { ConnectionsPage } from "../src/pages/Connections.tsx";
import { AutonomyPage } from "../src/pages/Autonomy.tsx";
import { ApprovalsPage } from "../src/pages/Approvals.tsx";
import { AccessPage } from "../src/pages/Access.tsx";
import { OfficePage } from "../src/pages/Office.tsx";
import { AskPage } from "../src/pages/Ask.tsx";
import { parseHash } from "../src/lib/route.ts";
import { CommandPalette } from "../src/components/CommandPalette.tsx";
import { ClientGrantEditor } from "../src/components/ClientGrant.tsx";
import { CredentialsSection } from "../src/pages/Credentials.tsx";
import { SettingsPage } from "../src/pages/Settings.tsx";
import { FeaturesPage } from "../src/pages/Features.tsx";
import { MySettingsPage } from "../src/pages/MySettings.tsx";
import { NotificationsPage } from "../src/pages/Notifications.tsx";
import { CollectionsPage } from "../src/pages/Collections.tsx";
import { ChangeDialog, CredentialReads } from "../src/components/CollectionChange.tsx";
import { OverviewPage } from "../src/pages/Overview.tsx";
import { StatusPage } from "../src/pages/Status.tsx";
import { AgentsPage } from "../src/pages/Agents.tsx";
import { SecurityPage } from "../src/pages/Security.tsx";
import { App } from "../src/App.tsx";
import { PublicationsCard } from "../src/pages/ConnectionPublications.tsx";
import { SearchRankingCard } from "../src/pages/SearchRanking.tsx";
import { BatchLaneCard } from "../src/pages/SpendBatchLane.tsx";

// Ask follows the hash like the real App does, so a thread link and a
// source link both land where they would in the panel.
function AskFixture() {
  const [route, setRoute] = useState(() => parseHash(location.hash));
  useEffect(() => {
    const onHash = () => setRoute(parseHash(location.hash));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  if (route.name === "page") return <PageViewPage slug={route.param} quote={route.quote ?? null} />;
  return <AskPage threadId={route.name === "ask" ? route.param : null} />;
}

// One collections change in its confirm dialog; the checks swap the change while it is open (window.swapChange).
function ChangeFixture() {
  const [id, setId] = useState("chatgpt");
  useEffect(() => { Object.assign(window, { swapChange: (next: string) => setId(next) }); }, []);
  return (
    <ChangeDialog title="Grant Work?" change={{ path: "/admin/api/collections/work/grant", body: { grantee: { kind: "token", id } } }}
      names={new Map()} onClose={() => {}} onDone={() => {}} />
  );
}

// Features follows the hash too: `#features/<id>` is the feature's own page.
function FeaturesFixture() {
  const [param, setParam] = useState(() => parseHash(location.hash).param);
  useEffect(() => {
    const onHash = () => setParam(parseHash(location.hash).param);
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  return <FeaturesPage param={param} />;
}

function PaletteFixture() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <AskFixture />
      <CommandPalette open={open} onClose={() => setOpen(false)} />
    </>
  );
}

const VIEWS: Record<string, () => React.ReactElement> = {
  jobs: () => <JobsWatchPage />,
  connections: () => <ConnectionsPage />,
  autonomy: () => <AutonomyPage />,
  approvals: () => <ApprovalsPage />,
  access: () => <AccessPage />,
  office: () => <OfficePage />,
  ask: () => <AskFixture />,
  palette: () => <PaletteFixture />,
  grant: () => <ClientGrantEditor clientId="client-1" onClose={() => {}} onSaved={() => {}} />,
  credentials: () => <CredentialsSection />,
  settings: () => <SettingsPage />,
  settingsfind: () => <SettingsPage param="q=MEMRAIN_RERANK" />,
  features: () => <FeaturesFixture />,
  me: () => <MySettingsPage />,
  notifications: () => <NotificationsPage param={null} onChange={() => {}} />,
  collections: () => <CollectionsPage start={null} />,
  overview: () => <OverviewPage />,
  status: () => <StatusPage />,
  agents: () => <AgentsPage />,
  security: () => <SecurityPage />,
  app: () => <App />,
  change: () => <ChangeFixture />,
  publications: () => <PublicationsCard />,
  ranking: () => <SearchRankingCard version="" onSaved={() => {}} />,
  batchlane: () => <BatchLaneCard />,
  reads: () => <CredentialReads kind="token" id={new URLSearchParams(location.search).get("id") ?? ""} />,
};

const root = createRoot(document.getElementById("root")!);
const view = VIEWS[new URLSearchParams(location.search).get("view") ?? ""];
// The page tour draws a view inside the admin's own frame, so widths and padding match the real panel.
const framed = (el: React.ReactElement) => new URLSearchParams(location.search).has("tour")
  ? <div className="app"><nav className="sidebar" aria-label="Main" /><main className="main">{el}</main></div>
  : el;
root.render(view ? framed(view()) : <PageViewPage slug="notes/history" />);
Object.assign(window, { unmountFixture: () => root.unmount() });
