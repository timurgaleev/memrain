import { useEffect, useId, useState } from "react";
import { useAsync } from "../hooks.ts";
import { fmtDate, fmtInt, fmtUsd } from "../lib/format.ts";
import { goesFurther, historyText, itemsWord, lastDays, span, type HistoryChoice, type HistorySetting, type HistoryState, type OlderMail } from "../lib/history.ts";
import { Dialog } from "./Dialog.tsx";
import { InfoTip } from "./InfoTip.tsx";
import { Section } from "./Tile.tsx";

/** The calls behind the dialog. */
export interface HistoryCalls {
  load: (id: string) => Promise<HistoryState>;
  /** A long count answers `done: false` with what it has so far: ask again. */
  count: (id: string, days: number) => Promise<OlderMail>;
  save: (id: string, choice: HistoryChoice) => Promise<{ days: number }>;
  errorText: (e: unknown) => string;
}

interface Account extends HistorySetting { id: string; label: string; enabled: boolean }

const capital = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
const codeOf = (e: unknown): unknown => (e instanceof Error && "code" in e ? e.code : null);

/** The account card's "How far back" row, and the way to change it. `locked` says why it cannot be changed here. */
export function HistoryRow({ account: a, calls, locked, onSaved }: {
  account: Account;
  calls: HistoryCalls;
  locked?: string | null;
  onSaved: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const text = historyText(a);
  if (text === null) return null;
  return (
    <>
      <dt>
        How far back{" "}
        <InfoTip label="How far back">
          New items always come in. Going further back loads older ones from the next sync on, newest first, within this account's daily limits.
        </InfoTip>
      </dt>
      <dd>
        {text}{" "}
        {locked
          ? <span className="muted small">{locked}</span>
          : <button type="button" className="btn-link" aria-label={`Change how far back ${a.label} goes`} onClick={() => setOpen(true)}>Change</button>}
        {open && <HistoryDialog account={a} calls={calls} onClose={() => setOpen(false)} onSaved={(message) => { setOpen(false); onSaved(message); }} />}
      </dd>
    </>
  );
}

function HistoryDialog({ account: a, calls, onClose, onSaved }: { account: Account; calls: HistoryCalls; onClose: () => void; onSaved: (message: string) => void }) {
  const state = useAsync(() => calls.load(a.id), [a.id]);
  return (
    <Dialog onClose={onClose} title={`How far back ${a.label} goes`}>
      <Section state={state}>
        {(now) => <HistoryForm account={a} calls={calls} now={now} reload={state.reload} onClose={onClose} onSaved={onSaved} />}
      </Section>
    </Dialog>
  );
}

function HistoryForm({ account: a, calls, now, reload, onClose, onSaved }: {
  account: Account;
  calls: HistoryCalls;
  now: HistoryState;
  reload: () => void;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const id = useId();
  // Null leaves it as it is now.
  const [days, setDays] = useState<number | null>(null);
  const [count, setCount] = useState<OlderMail | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const items = itemsWord(now.kind);
  const longer = days !== null && goesFurther(now, days);
  const extend = longer && now.keep_days !== null && now.keep_days < days;
  const counting = longer && now.counted && !now.fixed;
  const failure = (e: unknown) => (codeOf(e) === "provider_unavailable" ? "Gmail could not be reached to count the mail. Try again in a minute." : calls.errorText(e));

  // Counting years of mail takes minutes: each answer says how far it got, and the next one goes on from there.
  useEffect(() => {
    setCount(null);
    if (!counting) return;
    let live = true;
    void (async () => {
      try {
        for (;;) {
          const r = await calls.count(a.id, days!);
          if (!live) return;
          setCount(r);
          if (r.done) return;
        }
      } catch (e) {
        if (live) setError(failure(e));
      }
    })();
    return () => { live = false; };
  }, [a.id, days, counting, now.revision, attempt]);

  const counted = count?.done === true ? count : null;
  const revision = counting ? counted?.revision : now.revision;
  const ready = days !== null && !(longer && now.fixed) && revision !== undefined;

  const save = async () => {
    if (!ready) return;
    setBusy(true);
    setError("");
    try {
      const r = await calls.save(a.id, { days, revision, ...(extend ? { keep_days: days } : {}) });
      onSaved(longer
        ? `${a.label} loads ${lastDays(r.days)} of ${items} from the next sync on${a.enabled ? "" : ", once its sync is on"}.`
        : `${a.label} no longer loads ${items} older than ${span(r.days)}. What is already loaded stays.`);
    } catch (e) {
      setError(failure(e));
      setBusy(false);
      // What the choice was made from is out of date now: read it again.
      if (codeOf(e) === "account_changed" || codeOf(e) === "keep_too_short") {
        reload();
        setAttempt((n) => n + 1);
      }
    }
  };

  const asNow = now.days === null ? `Since ${fmtDate(now.since, new Date(), "UTC")} (now)` : `${capital(lastDays(now.days))} (now)`;
  return (
    <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <div className="confirm-field">
        <label htmlFor={`${id}-days`}>Load {items} from</label>
        <select id={`${id}-days`} value={days ?? ""} disabled={busy} onChange={(e) => { setDays(e.target.value === "" ? null : Number(e.target.value)); setError(""); }}>
          <option value="">{asNow}</option>
          {now.choices.filter((d) => d !== now.days).map((d) => <option key={d} value={d}>{capital(lastDays(d))}</option>)}
        </select>
      </div>
      {now.limit !== null && <p className="hint">{now.limit}</p>}
      {!longer && (
        <p className="dialog-text">
          {days !== null ? `Memrain stops loading older ${items}. What is already loaded stays. ` : ""}
          {now.reached === null ? "The first load has not finished yet." : `Loaded back to ${fmtDate(now.reached, new Date(), "UTC")}${now.loading ? ", and it is still loading more" : ""}.`}{" "}
          {now.keep_days === null
            ? `Memrain keeps this account's ${items} forever.`
            : `Memrain deletes its copy ${span(now.keep_days)} after the last activity.`}
        </p>
      )}
      {longer && now.fixed && (
        <div className="warning-bar" role="status">Older mail cannot be added to this account: it was connected before Memrain recorded how far back it had read.</div>
      )}
      {counting && !counted && !error && (
        <p className="muted" role="status">Counting older mail…{count && count.threads > 0 ? ` ${fmtInt(count.threads)} conversations so far.` : ""} Nothing is loaded yet.</p>
      )}
      {longer && !now.counted && (
        <p className="dialog-text">
          The next syncs bring in older {items}, newest first and up to {fmtInt(now.items_per_day)} a day, without holding up new ones. How much
          there is shows only as it loads; this account's daily limits cap the cost.
        </p>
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
          {counted.truncated && <div className="warning-bar" role="status">There is more mail than can be counted in one go. Choose a shorter time.</div>}
        </>
      )}
      {extend && ready && (
        <div className="notice" role="status">
          Memrain now deletes its copy of this account's {items} {span(now.keep_days!)} after the last activity. To go back {span(days)}, it
          keeps that copy for {span(days)} instead, and choosing a shorter time later does not shorten that. Other accounts do not change.
        </div>
      )}
      {error && (
        <p className="error-text" role="alert">
          {error}{" "}{counting && !counted && <button type="button" className="btn-link" onClick={() => { setError(""); setAttempt((n) => n + 1); }}>Count again</button>}
        </p>
      )}
      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={busy || !ready}>
          {busy ? "Saving…" : !longer ? "Save" : extend ? `Load and keep ${span(days)}` : `Load ${span(days)}`}
        </button>
      </div>
    </form>
  );
}
