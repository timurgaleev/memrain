import { useEffect, useId, useState } from "react";
import { automationApi } from "../api-automation.ts";
import { Dialog } from "../components/Dialog.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { Section } from "../components/Tile.tsx";
import { useAsync } from "../hooks.ts";
import { ApiError } from "../lib/passkey-fetch.ts";
import { withReauth } from "../lib/passkey-ceremony.ts";
import { fmtDate, fmtInt, fmtUsd } from "../lib/format.ts";
import { keepLabel } from "../lib/keep.ts";
import type { ConnectorAccountView, MailHistoryState, OlderMail } from "../lib/automation.ts";
import { actionError } from "./connection-actions.ts";

const span = (days: number) => keepLabel(days, "forever");

function failure(e: unknown): string {
  if (e instanceof ApiError && e.code === "provider_unavailable") return "Gmail could not be reached to count the mail. Try again in a minute.";
  return actionError(e);
}

/** The Gmail account card's mail history row: how far back mail is loaded, and the way to change it. */
export function MailHistoryRow({ account: a, onSaved }: { account: ConnectorAccountView; onSaved: (message: string) => void }) {
  const [open, setOpen] = useState(false);
  if (a.mail_history_days === undefined) return null;
  return (
    <>
      <dt>
        Mail history{" "}
        <InfoTip label="Mail history">
          How far back mail is loaded. New mail always comes in. A longer history loads older mail from the next sync on,
          newest first, within this account's daily limits. Promotions, Social, Spam and Trash are left out.
        </InfoTip>
      </dt>
      <dd>
        Last {span(a.mail_history_days)}{" "}
        {a.member_id === null
          ? <button type="button" className="btn-link" aria-label={`Change the mail history of ${a.account_label}`} onClick={() => setOpen(true)}>Change</button>
          : <span className="muted small">A member connected this account, so it cannot be changed here.</span>}
        {open && <MailHistoryDialog account={a} onClose={() => setOpen(false)} onSaved={(message) => { setOpen(false); onSaved(message); }} />}
      </dd>
    </>
  );
}

function MailHistoryDialog({ account: a, onClose, onSaved }: { account: ConnectorAccountView; onClose: () => void; onSaved: (message: string) => void }) {
  const state = useAsync(() => automationApi.mailHistory(a.id), [a.id]);
  return (
    <Dialog onClose={onClose} title={`Mail history of ${a.account_label}`}>
      <Section state={state}>
        {(now) => <MailHistoryForm account={a} now={now} onClose={onClose} onSaved={onSaved} />}
      </Section>
    </Dialog>
  );
}

function MailHistoryForm({ account: a, now, onClose, onSaved }: {
  account: ConnectorAccountView;
  now: MailHistoryState;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const id = useId();
  const [days, setDays] = useState(now.days);
  const [count, setCount] = useState<OlderMail | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const longer = days > now.days;
  const extend = longer && now.keep_days !== null && now.keep_days < days;

  // Counting years of mail takes minutes: each answer says how far it got, and the next one goes on from there.
  useEffect(() => {
    setCount(null);
    if (!longer || now.fixed) return;
    let live = true;
    void (async () => {
      try {
        for (;;) {
          const r = await automationApi.countOlderMail(a.id, days);
          if (!live) return;
          setCount(r);
          if (r.done) return;
        }
      } catch (e) {
        if (live) setError(failure(e));
      }
    })();
    return () => { live = false; };
  }, [a.id, days, longer, now.fixed, attempt]);

  const save = async () => {
    setBusy(true);
    setError("");
    try {
      const r = await withReauth(() => automationApi.setMailHistory(a.id, {
        days, ...(count?.done && count.revision ? { revision: count.revision } : {}), ...(extend ? { keep_days: days } : {}),
      }));
      onSaved(longer
        ? `Mail of the last ${span(r.days)} loads for ${a.account_label} from the next sync on${a.enabled ? "" : ", once its sync is on"}.`
        : `${a.account_label} no longer loads mail older than ${span(r.days)}. Mail already loaded stays.`);
    } catch (e) {
      setError(failure(e));
      setBusy(false);
      // The numbers may be out of date now: count again.
      if (e instanceof ApiError && (e.code === "account_changed" || e.code === "keep_too_short")) setAttempt((n) => n + 1);
    }
  };

  const options = now.choices.includes(now.days) ? now.choices : [...now.choices, now.days].sort((x, y) => x - y);
  const counted = count?.done === true ? count : null;
  const ready = days !== now.days && (!longer || counted?.revision !== undefined);
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (ready) void save(); }}>
      <div className="confirm-field">
        <label htmlFor={`${id}-days`}>Load mail from the last</label>
        <select id={`${id}-days`} value={days} disabled={busy} onChange={(e) => { setDays(Number(e.target.value)); setError(""); }}>
          {options.map((d) => <option key={d} value={d}>{span(d)}{d === now.days ? " (now)" : ""}</option>)}
        </select>
      </div>
      {!longer && (
        <p className="dialog-text">
          {days < now.days ? "Older mail stops loading. Mail already loaded stays. " : ""}
          {now.reached === null ? "No mail is loaded yet." : `Mail is loaded back to ${fmtDate(now.reached)}${now.loading ? ", and older mail is still loading" : ""}.`}{" "}
          {now.keep_days === null
            ? "This account's mail is kept forever."
            : `A conversation is deleted ${span(now.keep_days)} after its last message.`}
        </p>
      )}
      {longer && now.fixed && (
        <div className="warning-bar" role="status">Older mail cannot be added to this account: it was connected before Memrain recorded how far back it had read.</div>
      )}
      {longer && !now.fixed && !counted && !error && (
        <p className="muted" role="status">Counting older mail…{count && count.threads > 0 ? ` ${fmtInt(count.threads)} conversations so far.` : ""} Nothing is loaded yet.</p>
      )}
      {counted && (
        <>
          <dl className="kv preview-counts">
            <dt>Older conversations</dt><dd className="num">{counted.truncated ? "more than " : ""}{fmtInt(counted.threads)}</dd>
            {counted.new_threads !== counted.threads && <><dt>Not in Memrain yet</dt><dd className="num">{fmtInt(counted.new_threads)}</dd></>}
            <dt>Cost to make them searchable, once</dt><dd className="num">{counted.truncated ? "more than " : "about "}{fmtUsd(counted.est_embed_usd)}</dd>
            {!counted.truncated && <><dt>At this account's daily limits</dt>
              <dd className="num">{counted.days_at_limits === null ? "a limit is 0, nothing loads" : counted.days_at_limits === 1 ? "about a day" : `about ${fmtInt(counted.days_at_limits)} days`}</dd></>}
          </dl>
          {counted.truncated
            ? <div className="warning-bar" role="status">There is more mail than can be counted in one go. Choose a shorter time.</div>
            : extend && (
              <div className="notice" role="status">
                Conversations in this account are now deleted {span(now.keep_days!)} after their last message. Loading {span(days)} of mail also
                keeps this account's mail for {span(days)}, and choosing a shorter history later does not shorten that. Other accounts do not change.
              </div>
            )}
        </>
      )}
      {error && (
        <p className="error-text" role="alert">
          {error}{" "}{longer && !counted && <button type="button" className="btn-link" onClick={() => { setError(""); setAttempt((n) => n + 1); }}>Count again</button>}
        </p>
      )}
      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={busy || !ready}>
          {busy ? "Saving…" : !longer ? "Save" : extend ? `Load and keep ${span(days)}` : `Load ${span(days)} of mail`}
        </button>
      </div>
    </form>
  );
}
