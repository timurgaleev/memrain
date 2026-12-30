import { useCallback, useEffect, useId, useState, type ReactNode } from "react";
import type { DigestDestinations, DigestDestinationState } from "../admin-types.ts";
import { sendError } from "../lib/error-text.ts";
import { InfoTip } from "./InfoTip.tsx";

// My settings, Morning digest, Send to: where your digest goes.
// Telegram chats, the Slack, Teams and Google Chat channels set up on
// Notifications, and email to an address of the owner's choosing.

const TYPE: Record<string, string> = { telegram: "Telegram", slack: "Slack", teams: "Teams", google_chat: "Google Chat", email: "Email" };

function stateNote(state: DigestDestinationState, error: string | null): string | null {
  if (state === "failing") return `stopped after repeated errors${error ? `: ${sendError(error)}` : ""}; tick it again to retry`;
  if (state === "paused" && error) return `paused: ${sendError(error)}`;
  return null;
}

export interface SendToCalls {
  load: () => Promise<DigestDestinations>;
  setChat: (id: number, on: boolean) => Promise<DigestDestinations>;
  setChannel: (channelId: number, on: boolean) => Promise<DigestDestinations>;
  setEmail: (address: string | null) => Promise<DigestDestinations>;
  /** Why a change was not saved. */
  errorText: (e: unknown) => string;
}

/** `telegram`, `channels`: where a chat is linked and a channel is added, as the page links them. */
export function DigestSendTo({ calls, telegram, channels, onSaved }: { calls: SendToCalls; telegram: ReactNode; channels: ReactNode; onSaved?: () => void }) {
  const id = useId();
  const [data, setData] = useState<DigestDestinations | null>(null);
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const read = useCallback(() => {
    setError("");
    calls.load().then((d) => { setData(d); setAddress(d.email?.address ?? ""); }).catch(() => setError("Could not load where the digest goes."));
  }, [calls]);
  useEffect(read, [read]);

  const run = async (fn: () => Promise<DigestDestinations>) => {
    setBusy(true);
    setError("");
    try {
      const d = await fn();
      setData(d);
      setAddress(d.email?.address ?? "");
      onSaved?.();
    } catch (e) {
      setError(calls.errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (error && !data) return <div className="tile-error" role="alert"><span>{error}</span><button type="button" className="btn-link" onClick={read}>Retry</button></div>;
  if (!data) return null;
  const none = data.destinations.length === 0 && data.channels.length === 0;
  return (
    <fieldset className="feature-items" aria-labelledby={`${id}-title`}>
      <legend id={`${id}-title`} className="feature-item-name">
        Send to{" "}
        <InfoTip label="Send to">
          Where your own digest goes. Telegram gets Done, No need and Later buttons. Slack, Teams, Google Chat and email get a link per item
          that opens it here, after you sign in, with the same buttons. A Slack, Teams or Google Chat channel shows your whole digest to
          everyone in it. Add a Slack, Teams or Google Chat channel under {channels}.
        </InfoTip>
      </legend>
      {none && <p className="muted small">No chat or channel yet: link Telegram under {telegram}, or add a channel under {channels}.</p>}
      {data.destinations.map((d) => (
        <label key={`t${d.id}`} className="checkbox-label">
          <input type="checkbox" checked={d.state === "active"} disabled={busy} onChange={(e) => void run(() => calls.setChat(d.id, e.target.checked))} />
          <span>
            Telegram: {d.label}
            {stateNote(d.state, d.last_error) && <span className="muted small"> ({stateNote(d.state, d.last_error)})</span>}
          </span>
        </label>
      ))}
      {data.channels.map((c) => (
        <label key={`c${c.id}`} className="checkbox-label">
          <input type="checkbox" checked={c.destination?.state === "active"} disabled={busy} onChange={(e) => void run(() => calls.setChannel(c.id, e.target.checked))} />
          <span>
            {TYPE[c.type]}: {c.label}
            {c.destination && stateNote(c.destination.state, c.destination.last_error) && <span className="muted small"> ({stateNote(c.destination.state, c.destination.last_error)})</span>}
          </span>
        </label>
      ))}
      <form className="connect-form" onSubmit={(e) => { e.preventDefault(); void run(() => calls.setEmail(address.trim() === "" ? null : address.trim())); }}>
        <div className="field">
          <label htmlFor={`${id}-email`}>
            Email to{" "}
            <InfoTip label="Email">
              {data.email_configured
                ? "Your digest by email, to this address, every morning. Each email has a one-click unsubscribe link. Leave it empty to stop."
                : "Email needs an outgoing mail server first (System, Services). The address is kept until then."}
            </InfoTip>
          </label>
          <input id={`${id}-email`} type="email" value={address} maxLength={254} autoComplete="email" placeholder="you@example.com"
            disabled={busy} onChange={(e) => setAddress(e.target.value)} />
        </div>
        {data.email && stateNote(data.email.state, data.email.last_error) && <p className="muted small">{stateNote(data.email.state, data.email.last_error)}</p>}
        <button type="submit" className="btn btn-secondary btn-sm" disabled={busy || address.trim() === (data.email?.address ?? "")}>Save</button>
      </form>
      {error && <p className="setting-error" role="alert">{error}</p>}
    </fieldset>
  );
}
