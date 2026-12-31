import { useEffect, useId, useState } from "react";
import { InfoTip } from "../components/InfoTip.tsx";
import { PublicAddressTip } from "../components/PublicAddressTip.tsx";
import { automationApi } from "../api-automation.ts";
import { useAsync, useNow } from "../hooks.ts";
import { fmtAgo } from "../lib/format.ts";
import { withReauth } from "../lib/passkey-ceremony.ts";
import { telegramConnection, type TelegramChatView, type TelegramReport, type TelegramWebhookView } from "../lib/automation.ts";

/** How often the open card asks again, so a chat that used a link shows up without a reload. */
const POLL_MS = 10_000;

/** One sentence on what Telegram itself reports about the webhook. */
function webhookLine(w: TelegramWebhookView, now: number): string {
  const queued = w.pending_update_count ? ` ${w.pending_update_count} update${w.pending_update_count === 1 ? "" : "s"} waiting at Telegram.` : "";
  const lastError = w.last_error_at ? ` Last delivery error ${fmtAgo(w.last_error_at, now)}${w.last_error_message ? `: ${w.last_error_message}` : ""}.` : "";
  if (w.state === "ok") return `Telegram delivers messages to Memrain.${queued}${lastError}`;
  if (w.state === "missing") return `Telegram does not know where to deliver this bot's messages, so they go nowhere.${queued}`;
  if (w.state === "elsewhere") return `Telegram delivers this bot's messages to ${w.other_host ?? "another address"}, not to Memrain.${queued}${lastError}`;
  return `We could not ask Telegram (${w.error ?? "unknown error"}), so it is not known whether messages arrive.`;
}

/** Who holds a chat, as the card names them. */
function holder(c: TelegramChatView): string {
  return c.member_id === null ? "You" : (c.member_name || c.member_id);
}

/**
 * Services → Telegram: the bot token (sealed on the server, never shown
 * again), connect or disconnect its webhook, answer on/off, notifications,
 * and the linked chats. Saving
 * the token, connecting, linking and confirming a chat confirm with a
 * passkey when the session needs a step-up.
 */
export function TelegramCard({ onDone, onError }: { onDone: (message: string) => void; onError: (e: unknown) => void }) {
  const report = useAsync<TelegramReport>(() => automationApi.telegram(), [], { intervalMs: POLL_MS });
  const fieldId = useId();
  const now = useNow(60_000);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmForget, setConfirmForget] = useState(false);
  const [checks, setChecks] = useState<Record<string, string>>({});
  const [link, setLink] = useState<{ url: string; until: string; mark: string } | null>(null);
  // Pages fetched with "Show more", after the report's first page.
  const [more, setMore] = useState<{ chats: TelegramChatView[]; cursor: string | null } | null>(null);
  // A link works once. A chat that turns up may have used an earlier one, so the server says which links are used.
  const used = link !== null && (report.data?.used_links.includes(link.mark) ?? false);
  useEffect(() => { if (used) setLink(null); }, [used]);

  if (report.error && !report.data) return <section className="panel"><p className="error-text" role="alert">Telegram could not be loaded.</p></section>;
  if (!report.data) return <section className="panel"><div className="empty-note">Loading…</div></section>;
  const r = report.data;
  const bot = r.bot;

  const run = async (fn: () => Promise<string>) => {
    setBusy(true);
    try {
      onDone(await fn());
    } catch (e) {
      onError(e);
    }
    setBusy(false);
    setConfirmForget(false);
    report.reload();
  };
  const saveToken = () => run(async () => {
    await withReauth(() => automationApi.saveTelegramToken(token.trim()));
    setToken("");
    return bot.connected ? "Bot token replaced. Connect again to point the new bot at Memrain." : "Bot token saved. Connect it next.";
  });
  const connect = () => run(async () => {
    await withReauth(() => automationApi.connectTelegram());
    return "Telegram now sends this bot's messages to Memrain.";
  });
  const disconnect = () => run(async () => {
    const res = await automationApi.disconnectTelegram();
    return res.warning ? `Disconnected here, but Telegram did not confirm (${res.warning}).` : "Disconnected. Telegram no longer sends messages here.";
  });
  const forget = () => run(async () => {
    await automationApi.forgetTelegram();
    return "Bot token deleted.";
  });
  const toggle = (s: { enabled?: boolean; notify?: boolean }) => run(async () => {
    await automationApi.telegramSettings(s);
    if (s.enabled !== undefined) return s.enabled ? "The bot answers confirmed chats." : "The bot no longer answers.";
    return s.notify ? "You hear about problems in your confirmed chats." : "Problems are no longer sent to Telegram.";
  });
  const newLink = () => run(async () => {
    const res = await withReauth(() => automationApi.linkTelegram());
    if (!/^https:\/\/t\.me\/\w+\?start=[\w-]+$/.test(res.deep_link)) throw new Error("The server returned a link that does not open Telegram.");
    setLink({ url: res.deep_link, until: res.expires_at, mark: res.mark });
    return "Open the link in your Telegram and press Start, then confirm the chat here.";
  });
  const confirm = (c: TelegramChatView) => run(async () => {
    const chatId = c.chat_id ?? "";
    await withReauth(() => automationApi.confirmTelegramChat(chatId, c.legacy ? undefined : (checks[c.link_id] ?? "").trim()));
    return `${c.label || chatId} now gets answers from Memrain.`;
  });
  const reject = (c: TelegramChatView) => run(async () => {
    await automationApi.rejectTelegramChat(c.chat_id ?? "");
    return "Removed. That chat gets nothing from Memrain.";
  });
  const unlink = (c: TelegramChatView) => run(async () => {
    await automationApi.unlinkTelegramChat(c.chat_id ? { chat_id: c.chat_id } : { link_id: c.link_id });
    return `${c.label || c.chat_id || `${holder(c)}'s chat`} is unlinked and gets nothing more.`;
  });
  const test = () => run(async () => {
    const res = await automationApi.testTelegram();
    return `Test message sent to ${res.sent} chat${res.sent === 1 ? "" : "s"}.`;
  });

  // The first page is polled again while later pages stay: keep one row per linking.
  const chats = [...new Map([...r.chats, ...(more?.chats ?? [])].map((c) => [c.link_id, c])).values()];
  const nextCursor = (more ? more.cursor : r.chats_next_cursor) ?? null;
  const loadMore = async () => {
    if (nextCursor === null) return;
    setBusy(true);
    try {
      const page = await automationApi.telegramChats(nextCursor);
      setMore({ chats: [...(more?.chats ?? []), ...page.chats], cursor: page.next_cursor });
    } catch (e) {
      onError(e);
    }
    setBusy(false);
  };
  const mine = chats.filter((c) => c.member_id === null && c.state === "unconfirmed");
  const listed = chats.filter((c) => c.member_id !== null || c.state === "approved");
  const ownConfirmed = chats.some((c) => c.member_id === null && c.state === "approved");
  const w = r.webhook;
  const connection = telegramConnection(bot, w);
  const drifted = connection === "drifted";
  const retry = () => run(async () => {
    await automationApi.telegram(true);
    return "Asked Telegram again.";
  });

  return (
    <section className="panel provider-panel" aria-labelledby={`${fieldId}-title`}>
      <div className="panel-head">
        <h3 className="panel-title" id={`${fieldId}-title`}>Telegram</h3>
        {connection === "connected" && <span className="badge badge-read">Connected</span>}
        {connection === "drifted" && <span className="badge">Messages go elsewhere</span>}
        {connection === "check_failed" && <span className="badge">Check failed</span>}
        {connection === "not_connected" && <span className="badge">Not connected</span>}
        {connection === "none" && <span className="badge">Not set up</span>}
      </div>
      <p className="hint">
        The bot you ask questions and send notes to from Telegram.{" "}
        <InfoTip label="Telegram buttons and replies">
          Link your own chat. It answers from everything you can read, within your spending limit, and keeps anything that is not
          a question as a note. It also gets a short message when a problem comes up.{" "}
          An AI model reads each plain message and decides whether it is a question, a note, or about the morning
          digest; /ask and /note always do what they say. The digest has Done, No need and Later buttons for each
          item. Later hides an item for a week. A reply to the digest such as "I don't need to answer these" closes the items it
          names, "put 2 off for two weeks" brings one back on that day,
          and the bot lists what changed with an Undo button. Closed items show in the waiting list with their reason, and
          Undo opens them again. If the AI model does not answer, a message ending in ? is a
          question and anything else a note.
        </InfoTip>
      </p>
      {!r.vault.ready && <p className="error-text" role="alert">This server has no key to lock secrets with, so a bot token cannot be saved. {r.vault.reason}</p>}
      {!r.public_url && <p className="hint">Telegram needs Memrain's web address, and none is set yet. <PublicAddressTip /></p>}

      {bot.configured && (
        <p className="hint">
          Bot {bot.bot_username ? <code>@{bot.bot_username}</code> : "(no username)"}
          {bot.connected ? `, connected ${fmtAgo(bot.connected_at, now)}` : ""}; last message {bot.last_update_at ? fmtAgo(bot.last_update_at, now) : "never"}.
          {bot.last_error ? ` Last error: ${bot.last_error}.` : ""}
        </p>
      )}
      {bot.configured && w && (
        <p className={w.state === "ok" ? "hint" : "error-text"} role={w.state === "ok" ? undefined : "alert"}>
          {webhookLine(w, now)}
          {drifted ? " Select Reconnect to point it back here." : ""}
          {w.state === "unknown" && (
            <>
              {" "}
              <button className="btn btn-secondary btn-sm" type="button" disabled={busy} onClick={() => void retry()}>Retry</button>
            </>
          )}
        </p>
      )}

      {bot.configured && mine.length > 0 && (
        <div className="warning-bar" role="status">
          <p>
            <strong>Is this you?</strong> Confirm only a chat you linked yourself, with the number the bot sent there: your
            confirmed chat gets answers from everything you can read, as Ask does.
          </p>
          <ul className="account-list">
            {mine.map((c) => (
              <li key={c.link_id} className="account-row">
                <div className="account-head">
                  <span className="account-name">{c.label || "(no name)"}</span>
                  <span className="muted small">chat {c.chat_id}, linked {c.requested_at ? fmtAgo(c.requested_at, now) : "earlier"}</span>
                </div>
                {c.legacy && <p className="hint">This chat was linked before; confirm only if it is your own Telegram.</p>}
                <div className="account-actions">
                  {!c.legacy && (
                    <input
                      aria-label={`Number for ${c.label || c.chat_id}`}
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      value={checks[c.link_id] ?? ""}
                      onChange={(e) => setChecks((m) => ({ ...m, [c.link_id]: e.target.value }))}
                    />
                  )}
                  <button className="btn btn-primary btn-sm" type="button" disabled={busy || (!c.legacy && !/^\d{6}$/.test((checks[c.link_id] ?? "").trim()))} onClick={() => void confirm(c)}>Confirm</button>
                  <button className="btn btn-secondary btn-sm" type="button" disabled={busy} onClick={() => void reject(c)}>Not me</button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      <form className="connect-form" onSubmit={(e) => { e.preventDefault(); void saveToken(); }}>
        <div className="field connect-key">
          <label htmlFor={fieldId}>{bot.configured ? "Replace bot token" : "Bot token from BotFather"}</label>
          <input id={fieldId} type="password" value={token} autoComplete="off" spellCheck={false} placeholder="123456:ABC…" onChange={(e) => setToken(e.target.value)} />
        </div>
        <button className="btn btn-primary" type="submit" disabled={busy || !r.vault.ready || token.trim() === ""}>{busy ? "Checking…" : "Save token"}</button>
      </form>

      {bot.configured && (
        <>
          <div className="tick-row">
            <label className="checkbox-label">
              <input type="checkbox" checked={bot.enabled} disabled={busy} onChange={(e) => void toggle({ enabled: e.target.checked })} />
              Answer messages
            </label>
            <label className="checkbox-label">
              <input type="checkbox" checked={bot.notify} disabled={busy} onChange={(e) => void toggle({ notify: e.target.checked })} />
              Tell me about problems
            </label>
          </div>
          <div className="attention-actions">
            {drifted && <button className="btn btn-primary" type="button" disabled={busy || !r.public_url} onClick={() => void connect()}>Reconnect</button>}
            {bot.connected
              ? <button className="btn btn-secondary" type="button" disabled={busy} onClick={() => void disconnect()}>Disconnect</button>
              : <button className="btn btn-primary" type="button" disabled={busy || !r.public_url} onClick={() => void connect()}>Connect</button>}
            <button className="btn btn-secondary" type="button" disabled={busy || !bot.connected || !ownConfirmed} onClick={() => void test()}>Send me a test</button>
            {confirmForget ? (
              <>
                <button className="btn btn-danger" type="button" disabled={busy} onClick={() => void forget()}>Delete token now</button>
                <button className="btn-link" type="button" disabled={busy} onClick={() => setConfirmForget(false)}>Cancel</button>
              </>
            ) : (
              <button className="btn btn-danger" type="button" disabled={busy} onClick={() => setConfirmForget(true)}>Delete token</button>
            )}
          </div>

          <h4 className="panel-title">Chats</h4>
          <p className="hint">
            Link your own chat: open the link in Telegram and press Start, then confirm the chat here. A link works once, within
            10 minutes. You can unlink any chat.
          </p>
          <div className="attention-actions">
            <button className="btn btn-secondary" type="button" disabled={busy || !bot.connected || !bot.enabled || !bot.bot_username} onClick={() => void newLink()}>
              {link ? "New link" : "Link my Telegram"}
            </button>
            {link && !used && (Date.parse(link.until) > now
              ? <a href={link.url} target="_blank" rel="noopener noreferrer">Open the link in Telegram</a>
              : <span className="muted small" role="status">The link has run out. If you did not use it, press New link.</span>)}
          </div>
          {listed.length === 0 && <div className="empty-note">No chats yet.</div>}
          {listed.length > 0 && (
            <ul className="account-list">
              {listed.map((c) => (
                <li key={c.link_id} className="account-row">
                  <div className="account-head">
                    <span className="account-name">{c.chat_id === undefined ? `${holder(c)}'s chat` : (c.label || "(no name)")}</span>
                    {c.state === "approved"
                      ? <span className="badge badge-read">Confirmed</span>
                      : <span className="badge">Waiting for {holder(c)} to confirm</span>}
                    {c.chat_id !== undefined && <span className="muted small">{holder(c)}; chat {c.chat_id}; last message {c.last_message_at ? fmtAgo(c.last_message_at, now) : "never"}</span>}
                  </div>
                  <div className="account-actions">
                    <button className="btn btn-danger btn-sm" type="button" disabled={busy} aria-label={`Unlink ${c.label || c.chat_id || `${holder(c)}'s chat`}`} onClick={() => void unlink(c)}>Unlink</button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {nextCursor !== null && (
            <div className="attention-actions">
              <span className="muted small">{chats.length} of {r.chats_total} chats</span>
              <button className="btn btn-secondary btn-sm" type="button" disabled={busy} onClick={() => void loadMore()}>Show more</button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
