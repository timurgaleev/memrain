import { useEffect, useId, useState } from "react";
import { CopyField } from "../components/CopyField.tsx";
import { chatApi, actionErrorText } from "./chat-api.ts";
import { useNow } from "../hooks.ts";
import { fmtDate } from "../lib/format.ts";
import type { LiveShares } from "./events.ts";

const MIN = 8;

type Phase =
  | { kind: "idle" }
  | { kind: "asking" }
  | { kind: "shared"; url: string; until: string; id: string }
  | { kind: "ended"; count: number };

/**
 * Share one answer as a password link that works for 7 days. The person
 * opening it sees the answer and its source titles, nothing else. The link is
 * shown once; ending it stops every link to this answer. `live`: the links the
 * server says still work, which it cannot show again. `canShare`: the server
 * said that new links may be made. `onChanged` asks it for `live` again.
 */
export function ShareButton({ messageId, live, canShare, onChanged }: { messageId: string; live: LiveShares | null; canShare: boolean; onChanged?: () => void }) {
  const [links, setLinks] = useState(live);
  // The server's last answer counts, not what this page added up: links end and are made elsewhere too.
  useEffect(() => setLinks(live), [live]);
  const now = useNow(60_000);
  const due = links !== null && Date.parse(links.next) <= now;
  // Asked again every minute until an answer comes: one that failed changes nothing here.
  useEffect(() => { if (due) onChanged?.(); }, [due, now]);
  const open = links !== null && Date.parse(links.until) > now ? links : null;
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const id = useId();
  const hintId = useId();

  const create = async () => {
    if (password.length < MIN) {
      setError(`Use at least ${MIN} characters.`);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const r = await chatApi.share(messageId, password);
      setPassword("");
      setLinks({ count: (open?.count ?? 0) + 1, until: r.expiresAt, next: open?.next ?? r.expiresAt, ids: [...(open?.ids ?? []), r.id] });
      setPhase({ kind: "shared", url: new URL(r.url, window.location.origin).toString(), until: r.expiresAt, id: r.id });
      onChanged?.();
    } catch (e) {
      setError(actionErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  const end = async () => {
    setBusy(true);
    setError("");
    try {
      await chatApi.unshare(messageId);
      setPhase({ kind: "ended", count: open?.count ?? 1 });
      setLinks(null);
    } catch (e) {
      setError(actionErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  const endButton = open && <button type="button" className="btn-link" disabled={busy} onClick={() => void end()}>{busy ? "Ending…" : open.count === 1 ? "End link" : `End all ${open.count} links`}</button>;
  const newButton = canShare && <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => { setError(""); setPhase({ kind: "asking" }); }}>{open || phase.kind === "shared" ? "Make a new link" : "Share link"}</button>;
  const problem = error && <span className="error-text small" role="alert">{error}</span>;

  if (phase.kind === "idle" || phase.kind === "ended") {
    return (
      <span className="chat-share">
        {open && <span className="chat-saved">Shared until {fmtDate(open.until)}</span>}
        {endButton}
        {newButton}
        {phase.kind === "ended" && <span className="chat-saved" role="status">{phase.count === 1 ? "Link ended." : "All links ended."}</span>}
        {problem}
      </span>
    );
  }

  if (phase.kind === "asking") {
    return (
      <form className="chat-share chat-share-form" onSubmit={(e) => { e.preventDefault(); if (!busy) void create(); }}>
        <label htmlFor={id} className="small">Password for the link</label>
        <input
          id={id}
          type="password"
          autoComplete="new-password"
          maxLength={200}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          aria-describedby={hintId}
          autoFocus
        />
        <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>{busy ? "Creating…" : "Create link"}</button>
        <button type="button" className="btn-link" onClick={() => { setPhase({ kind: "idle" }); setPassword(""); setError(""); }}>Cancel</button>
        <span id={hintId} className="chat-share-hint">
          Anyone with the link and this password can read the answer and its source titles for 7 days. Send the password separately.
        </span>
        {problem}
      </form>
    );
  }

  const works = open !== null && open.ids.includes(phase.id) && Date.parse(phase.until) > now;
  return (
    <div className="chat-share chat-share-done">
      {works && <CopyField value={phase.url} label="Share link" />}
      <span className="chat-share-hint">
        {works ? `Works until ${fmtDate(phase.until)}. This is the only time the link is shown.` : "This link has ended."}
      </span>
      {endButton}
      {!works && newButton && <span className="chat-share">{newButton}</span>}
      {problem}
    </div>
  );
}
