import { useState } from "react";
import { api } from "../api.ts";
import { usePagedList } from "../hooks.ts";
import { LoadMore } from "../components/LoadMore.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { fmtAgo } from "../lib/format.ts";
import { DIGEST_BLOCKED_PAGE, digestLine } from "../lib/automation.ts";
import { type ActionLink, actionLink, kindLabel, linkedNotificationId, refLabel } from "../lib/notifications.ts";
import type { AdminNotification, NotificationList } from "../admin-types.ts";
import { ChannelsCard } from "./NotificationChannels.tsx";
import { PurgedItems } from "../components/PurgedItems.tsx";
import { SetAsideList } from "../components/SetAsideList.tsx";
import { AlertSettings } from "../components/AlertSettings.tsx";
import { errorSentence } from "../lib/error-text.ts";

const WEBHOOK_COPY: Record<NotificationList["webhook"]["state"], string> = {
  off: "New problems show here, and in every place you add below.",
  refused: "The address set on the server for sending problems was refused, so nothing is sent there. The person who runs the server can see why.",
  on: "Each new problem is also sent to the address set on the server.",
};

/** The page that can fix what stops your digest. */
const BLOCKED_PAGE = { "#features/digest": "Open Features", "#me": "Open My settings", "#autonomy": "Open Tasks" };

function Fix({ link }: { link: ActionLink | null }) {
  return link && <div><a href={link.href}>Open {link.page}</a></div>;
}

export function NotificationsPage({ param, onChange }: { param: string | null; onChange: () => void }) {
  const [all, setAll] = useState(false);
  const [error, setError] = useState("");
  const list = usePagedList<AdminNotification, Omit<NotificationList, "notifications" | "next_cursor">>(async (cursor, limit, signal) => {
    const { notifications, next_cursor, ...rest } = await api.notifications(all, { limit, cursor }, signal);
    return { items: notifications, next: next_cursor, meta: rest };
  }, [all], { pageSize: 200, intervalMs: 60_000 });
  const r = list.data?.meta ? { ...list.data.meta, notifications: list.data.items } : null;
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
            Problems{" "}
            <InfoTip label="Problems">
              For example: a connected account that stopped syncing or needs signing in again, a
              background task that paused itself, a spending limit reached, text held for your approval, many tasks failing,
              Telegram no longer reaching Memrain, or the server disk almost full. Each one says what happened and what to do,
              and closes by itself once the problem is gone.
            </InfoTip>
          </h1>
          <PageIntro>What needs your attention, what to do about it, and who is told.</PageIntro>
        </div>
        <div className="segmented" role="group" aria-label="Show">
          <button className={all ? "" : "active"} aria-pressed={!all} onClick={() => setAll(false)}>Open</button>
          <button className={all ? "active" : ""} aria-pressed={all} onClick={() => setAll(true)}>All</button>
        </div>
      </div>

      {error && <div className="tile-error tile-error-inline"><span>{error}</span></div>}

      {list.status === "error" && (
        <div className={`tile-error${r === null ? "" : " tile-error-inline"}`} role="alert">
          <span>We could not check for problems.</span>
          <button className="btn-link" onClick={list.reload}>Try again</button>
        </div>
      )}
      {r === null && list.status !== "error" && <div className="skeleton" aria-busy="true" aria-label="Loading"><span /><span /></div>}
      {r !== null && (
        <>
          <p className={r.webhook.state === "refused" ? "warning-bar" : "muted small mb-1"} role={r.webhook.state === "refused" ? "status" : undefined}>{WEBHOOK_COPY[r.webhook.state]}</p>
          <p className="muted small mb-3">
            Morning digest: {digestLine(r.digest, now)}{" "}
            {r.digest.blocker !== null && DIGEST_BLOCKED_PAGE[r.digest.blocker] !== undefined && (
              <><a href={DIGEST_BLOCKED_PAGE[r.digest.blocker]}>{BLOCKED_PAGE[DIGEST_BLOCKED_PAGE[r.digest.blocker]!]}</a>{" "}</>
            )}
            <InfoTip label="Morning digest">
              Every morning you get one message with today's calendar, the promises you have not kept yet and what
              waits on you; a day with nothing in it gets a short "Nothing waits for you". /digest off in your
              Telegram chat stops it. Turn it on and choose where it goes in <a href="#me">My settings</a>. The
              time is on <a href="#features/digest">Features</a>.
            </InfoTip>
          </p>
          {!r.external_delivery && (r.summary.by_kind["telegram_webhook_lost"] ?? 0) > 0 && (
            <div className="tile-error tile-error-inline" role="alert">
              <span>Telegram no longer reaches Memrain and nothing else is set up to tell you, so this can only be seen here. Add a Slack, Teams or Google Chat channel below.</span>
            </div>
          )}
          {r.notifications.length === 0 ? (
            <div className="empty-note">
              {all ? "No problem has been recorded yet." : `${list.status === "error" ? "Everything was working." : "Everything is working."} Last checked ${fmtAgo(new Date(list.updatedAt ?? now).toISOString(), now)}.`}
            </div>
          ) : (
            <>
              {r.summary.unread > 0 && (
                <div className="mt-2 mb-2"><button className="btn btn-secondary btn-sm" onClick={() => markRead("all")}>Mark all read</button></div>
              )}
              <div className="table-wrap">
                <table className="stack-table problems-table">
                  <thead>
                    <tr><th>What</th><th>Opened</th><th>What to do</th><th><span className="sr-only">Actions</span></th></tr>
                  </thead>
                  <tbody>
                    {r.notifications.map((n) => ({ ...n, about: refLabel(n.kind, n.ref, n.label) })).map((n) => (
                      <tr key={n.id} id={`notification-${n.id}`} className={n.id === linked ? "active" : undefined}>
                        <th scope="row">
                          {n.read_at === null && n.resolved_at === null && <span className="badge badge-write">new</span>}{" "}
                          {kindLabel(n.kind)}
                          {n.about && <div className="muted small" title={n.ref}>{n.about}</div>}
                        </th>
                        <td data-label="Opened">
                          {fmtAgo(n.reopened_at ?? n.created_at, now)}
                          {n.resolved_at !== null && <div className="muted">resolved {fmtAgo(n.resolved_at, now)}</div>}
                        </td>
                        <td data-label="What to do">
                          {n.hint}
                          {n.resolved_at === null && <Fix link={actionLink(n.kind, n.ref)} />}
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
              <LoadMore list={list} left={r.total - r.notifications.length} />
            </>
          )}
        </>
      )}

      <ChannelsCard />

      <SetAsideList load={api.setAside} bringBack={api.bringBack} />
      <PurgedItems load={api.purged} allow={api.allowAgain} />

      <AlertSettings />
    </>
  );
}
