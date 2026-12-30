import { useId, useState } from "react";
import { api } from "../api.ts";
import { useAsync } from "../hooks.ts";
import { sendError } from "../lib/error-text.ts";
import { withReauth } from "../lib/passkey-ceremony.ts";
import type { NotificationChannel, NotificationChannelList } from "../admin-types.ts";
import { InfoTip } from "../components/InfoTip.tsx";

const TYPE_NAMES: Record<NotificationChannel["type"], string> = { webhook: "Address set on the server", telegram: "Telegram", slack: "Slack", teams: "Teams", google_chat: "Google Chat" };
type ChatType = "slack" | "teams" | "google_chat";
const isChat = (t: NotificationChannel["type"]): t is ChatType => t === "slack" || t === "teams" || t === "google_chat";
const PLACEHOLDER: Record<ChatType, string> = {
  slack: "https://hooks.slack.com/services/…",
  teams: "https://…logic.azure.com/workflows/…",
  google_chat: "https://chat.googleapis.com/v1/spaces/…/messages?key=…&token=…",
};

/** Where a built-in channel is switched on, since this card cannot. */
const BUILT_IN_HINT: Record<"webhook" | "telegram", string> = {
  webhook: "The person who runs the server sets this one.",
  telegram: "Connect Telegram on Services and switch its messages on.",
};

function statusLine(c: NotificationChannel): string {
  const parts = [c.working ? "sending" : "off"];
  if (c.pending > 0) parts.push(`${c.pending} waiting`);
  if (c.failed > 0) parts.push(`${c.failed} failed this week${c.last_error ? ` (${sendError(c.last_error)})` : ""}`);
  return parts.join(", ");
}

/**
 * "Where problems are sent" (on Problems; Services links here): where each problem,
 * and the owner's morning digest when ticked under My settings, is sent. Slack,
 * Teams and Google Chat channels are added with their incoming-webhook URL, which the server seals
 * and never shows again; adding one confirms with a passkey when the session
 * needs a step-up.
 */
export function ChannelsCard() {
  const list = useAsync<NotificationChannelList>((signal) => api.notificationChannels(signal), [], { intervalMs: 60_000 });
  const fieldId = useId();
  const [type, setType] = useState<ChatType>("slack");
  const [url, setUrl] = useState("");
  const [label, setLabel] = useState("");
  const [healthOnly, setHealthOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  // The add form waits behind a button; most owners set a channel up once.
  const [adding, setAdding] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [confirmRemove, setConfirmRemove] = useState<number | null>(null);

  const run = async (fn: () => Promise<string>) => {
    setBusy(true);
    setMessage("");
    setError("");
    try {
      setMessage(await fn());
    } catch (e) {
      setError(e instanceof Error ? e.message : "The request failed.");
    }
    setBusy(false);
    setConfirmRemove(null);
    list.reload();
  };

  const add = () => run(async () => {
    await withReauth(() => api.addNotificationChannel({ type, url: url.trim(), ...(label.trim() ? { label: label.trim() } : {}), kinds: healthOnly ? "health" : "all", recovery: true }));
    setUrl("");
    setLabel("");
    setAdding(false);
    return `${TYPE_NAMES[type]} channel added. Send a test to check it.`;
  });
  const update = (c: NotificationChannel, patch: { kinds?: "all" | "health"; recovery?: boolean }) =>
    run(async () => {
      await api.updateNotificationChannel(c.id, patch);
      return "Channel updated.";
    });
  const remove = (c: NotificationChannel) => run(async () => {
    await api.removeNotificationChannel(c.id);
    return "Channel removed; its URL is deleted.";
  });
  const test = (c: NotificationChannel) => run(async () => {
    await api.testNotificationChannel(c.id);
    return `Test sent to ${c.label || TYPE_NAMES[c.type]}.`;
  });

  return (
    <section className="panel mt-4" aria-labelledby={`${fieldId}-title`}>
      <div className="panel-head">
        <h3 className="panel-title" id={`${fieldId}-title`}>Where problems are sent</h3>
      </div>
      <p className="muted small">
        Who is told when something stops working, besides this page.{" "}
        <InfoTip label="where problems are sent">
          Each channel gets every problem, or only the health alerts (an account stopped syncing, Telegram stopped working, tasks failing, disk almost full), and a short message when the problem is fixed. That Telegram stopped working is never sent through Telegram.
          {" "}You can also have your own morning digest sent to a Slack, Teams or Google Chat channel: tick it in My settings, under Send to.
          Everyone who can read that channel then sees the whole digest (names, subjects, reasons), so pick a channel only you read.
        </InfoTip>
      </p>
      {message && <p className="hint" role="status">{message}</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
      {list.error !== null && !list.data && <p className="error-text" role="alert">We could not load this list. It is tried again every minute.</p>}
      {list.data && !list.data.channels.some((c) => c.working) && (
        <p className="empty-note">
          Nobody is told yet: problems show on this page only. Add Slack, Teams or Google Chat below, or connect Telegram on <a href="#services">Services</a>.
        </p>
      )}
      {list.data && (
        <ul className="account-list">
          {list.data.channels.map((c) => (
            <li key={c.id} className="account-row">
              <div className="account-head">
                <span className="account-name">{c.label || TYPE_NAMES[c.type]}</span>
                <span className="muted small">
                  {TYPE_NAMES[c.type]}{c.url_host ? ` (${c.url_host})` : ""}: {statusLine(c)}
                </span>
                {(c.type === "webhook" || c.type === "telegram") && !c.working && <span className="muted small">{BUILT_IN_HINT[c.type]}</span>}
              </div>
              <div className="account-actions">
                <label className="checkbox-label">
                  <input type="checkbox" checked={c.kinds === "health"} disabled={busy} onChange={(e) => void update(c, { kinds: e.target.checked ? "health" : "all" })} />
                  Health alerts only
                </label>
                <label className="checkbox-label">
                  <input type="checkbox" checked={c.recovery} disabled={busy} onChange={(e) => void update(c, { recovery: e.target.checked })} />
                  Say when fixed
                </label>
                {c.type !== "webhook" && (
                  <button className="btn btn-secondary btn-sm" type="button" disabled={busy || !c.working} onClick={() => void test(c)}>Send test</button>
                )}
                {isChat(c.type) && (confirmRemove === c.id ? (
                  <>
                    <button className="btn btn-danger btn-sm" type="button" disabled={busy} onClick={() => void remove(c)}>Remove now</button>
                    <button className="btn-link" type="button" disabled={busy} onClick={() => setConfirmRemove(null)}>Cancel</button>
                  </>
                ) : (
                  <button className="btn btn-danger btn-sm" type="button" disabled={busy} onClick={() => setConfirmRemove(c.id)}>Remove</button>
                ))}
              </div>
            </li>
          ))}
        </ul>
      )}

      {!adding && (
        <button type="button" className="btn btn-secondary btn-sm mt-3" onClick={() => setAdding(true)}>Add a channel</button>
      )}
      {adding && <form className="connect-form" onSubmit={(e) => { e.preventDefault(); void add(); }}>
        <div className="field">
          <label htmlFor={`${fieldId}-type`}>Channel type</label>
          <select id={`${fieldId}-type`} value={type} disabled={busy}
            onChange={(e) => setType(e.target.value === "teams" ? "teams" : e.target.value === "google_chat" ? "google_chat" : "slack")}>
            <option value="slack">Slack (Incoming Webhook)</option>
            <option value="teams">Teams (Workflows or Incoming Webhook)</option>
            <option value="google_chat">Google Chat (space webhook)</option>
          </select>
        </div>
        <div className="field connect-key">
          <label htmlFor={`${fieldId}-url`}>Webhook URL</label>
          <input
            id={`${fieldId}-url`} type="password" value={url} autoComplete="off" spellCheck={false}
            placeholder={PLACEHOLDER[type]}
            onChange={(e) => setUrl(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor={`${fieldId}-label`}>Name (optional)</label>
          <input id={`${fieldId}-label`} type="text" value={label} maxLength={64} onChange={(e) => setLabel(e.target.value)} />
        </div>
        <label className="checkbox-label">
          <input type="checkbox" checked={healthOnly} disabled={busy} onChange={(e) => setHealthOnly(e.target.checked)} />
          Health alerts only
        </label>
        <button className="btn btn-primary" type="submit" disabled={busy || url.trim() === ""}>{busy ? "Saving…" : "Add channel"}</button>
        <button className="btn btn-secondary" type="button" disabled={busy} onClick={() => setAdding(false)}>Cancel</button>
      </form>}
    </section>
  );
}
