import { useState } from "react";
import { api } from "../api.ts";
import { useAsync } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { fmtAgo } from "../lib/format.ts";
import { DIGEST_BLOCKED, digestLine } from "../lib/automation.ts";
import { actionPage, actionParam, kindLabel, linkedNotificationId } from "../lib/notifications.ts";
import { buildHash } from "../lib/route.ts";
import type { RouteName } from "../lib/route.ts";
import { navPlace } from "../lib/nav.ts";
import type { NotificationList } from "../admin-types.ts";
import { ChannelsCard } from "./NotificationChannels.tsx";
import { SetAsideList } from "../components/SetAsideList.tsx";
import { AlertSettings } from "../components/AlertSettings.tsx";
import { errorSentence } from "../lib/error-text.ts";

const WEBHOOK_COPY: Record<NotificationList["webhook"]["state"], string> = {
  off: "New notifications show here, and in every channel you add below.",
  refused: "The webhook set on the server is refused, so it sends nothing. The person who runs the server can see why.",
  on: "Each new notification is also sent to the webhook set on the server.",
};

/** The page that can fix what stops the digest. */
const BLOCKED_PAGE = { "#features/digest": "Open Features", "#me": "Open My settings", "#autonomy": "Open Background tasks" };
// The page as the sidebar names it: "Sources", "Background tasks".
const pageTitle = (name: RouteName) => navPlace(name)?.tab.label ?? name;

export function NotificationsPage({ param, onChange }: { param: string | null; onChange: () => void }) {
  const [all, setAll] = useState(false);
  const [error, setError] = useState("");
  const list = useAsync<NotificationList>((signal) => api.notifications(all, signal), [all], { intervalMs: 60_000 });
  const linked = linkedNotificationId(param);
  const now = Date.now();

  const markRead = async (ids: number[] | "all") => {
    setError("");
    try {
      await api.markNotificationsRead(ids);
    } catch (e) {
      setError(errorSentence(e));
    }
    list.reload();
    onChange();
  };

  return (
    <>
      <div className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">
            Notifications{" "}
            <InfoTip label="Notifications">
              For example: a connected account that stopped syncing or needs signing in again, a
              background task that paused itself, a spending limit reached, text held for your approval, many tasks failing,
              Telegram no longer reaching Memrain, or the server disk almost full. Each one says what happened and what to do,
              and closes by itself once the problem is gone.
            </InfoTip>
          </h1>
          <PageIntro>Problems that need you.</PageIntro>
        </div>
        <div className="segmented" role="group" aria-label="Show">
          <button className={all ? "" : "active"} aria-pressed={!all} onClick={() => setAll(false)}>Open</button>
          <button className={all ? "active" : ""} aria-pressed={all} onClick={() => setAll(true)}>All</button>
        </div>
      </div>

      {error && <div className="tile-error tile-error-inline"><span>{error}</span></div>}

      <Section state={list}>
        {(r) => (
          <>
            <p className={r.webhook.state === "refused" ? "warning-bar" : "muted small mb-1"} role={r.webhook.state === "refused" ? "status" : undefined}>{WEBHOOK_COPY[r.webhook.state]}</p>
            <p className="muted small mb-3">
              Morning digest: {digestLine(r.digest, now)}{" "}
              {r.digest.blocker !== null && DIGEST_BLOCKED[r.digest.blocker].href !== undefined && (
                <><a href={DIGEST_BLOCKED[r.digest.blocker].href}>{BLOCKED_PAGE[DIGEST_BLOCKED[r.digest.blocker].href!]}</a>{" "}</>
              )}
              <InfoTip label="Morning digest">
                Every morning you get one message with today's calendar, the promises you have not kept yet and what
                waits on you; a day with nothing in it gets a short "Nothing waits for you". /digest off in your
                Telegram chat stops it. Turn it on and choose where it goes in <a href="#me">My settings</a>. The
                time is on <a href="#features/digest">Features</a>.
              </InfoTip>
            </p>
            {!r.external_delivery && r.notifications.some((n) => n.kind === "telegram_webhook_lost" && n.resolved_at === null) && (
              <div className="tile-error tile-error-inline" role="alert">
                <span>The Telegram webhook is lost and no other channel is set up, so this alert can only be seen here. Add a Slack or Teams channel below.</span>
              </div>
            )}
            {r.notifications.length === 0 ? (
              <div className="empty-note">{all ? "No notifications kept." : "Nothing needs attention."}</div>
            ) : (
              <>
                {r.summary.unread > 0 && (
                  <div className="mb-2"><button className="btn btn-secondary btn-sm" onClick={() => markRead("all")}>Mark all read</button></div>
                )}
                <div className="table-wrap">
                  <table className="stack-table">
                    <thead>
                      <tr><th>What</th><th>Opened</th><th>What to do</th><th><span className="sr-only">Actions</span></th></tr>
                    </thead>
                    <tbody>
                      {r.notifications.map((n) => (
                        <tr key={n.id} id={`notification-${n.id}`} className={n.id === linked ? "active" : undefined}>
                          <th scope="row">
                            {n.read_at === null && n.resolved_at === null && <span className="badge badge-write">new</span>}{" "}
                            {kindLabel(n.kind)}
                            {n.ref && <div className="muted small">{n.ref}</div>}
                          </th>
                          <td data-label="Opened">
                            {fmtAgo(n.reopened_at ?? n.created_at, now)}
                            {n.resolved_at !== null && <div className="muted">resolved {fmtAgo(n.resolved_at, now)}</div>}
                          </td>
                          <td data-label="What to do">
                            {n.hint}
                            {n.resolved_at === null && actionPage(n.kind) !== null && (
                              <div><a href={buildHash({ name: actionPage(n.kind)!, param: actionParam(n.kind) })}>Open {pageTitle(actionPage(n.kind)!)}</a></div>
                            )}
                          </td>
                          <td className="row-actions">
                            {n.read_at === null && n.resolved_at === null && (
                              <button className="btn-link" onClick={() => markRead([n.id])}>Mark read</button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </>
        )}
      </Section>

      <ChannelsCard />

      <SetAsideList load={api.setAside} bringBack={api.bringBack} />

      <AlertSettings />
    </>
  );
}
