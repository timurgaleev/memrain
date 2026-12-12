import { useEffect, useId, useState } from "react";
import { automationApi } from "../api-automation.ts";
import { ApiError } from "../lib/passkey-fetch.ts";
import { fmtInt } from "../lib/format.ts";
import { MAX_SHARED_DRIVES, type ConnectorAccountView, type SharedDrivesReport } from "../lib/automation.ts";
import { actionError } from "./connection-actions.ts";

/** Past this many drives the list gets a filter field. */
const FILTER_FROM = 12;

/** The server's own sentence for a refusal it explained, else the shared copy. */
function pickerError(e: unknown): string {
  if (e instanceof ApiError && typeof e.body.message === "string" && e.body.message !== "") return e.body.message;
  return actionError(e);
}

/**
 * Which Google shared drives a Drive account reads: every one it is a member
 * of (the default, new drives included), or only the ticked ones, where none
 * ticked reads no shared drive. The account's own drive and files shared with
 * it are read either way.
 */
export function SharedDrivePicker({ account, id, onClose, onSaved }: {
  account: ConnectorAccountView;
  id: string;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [report, setReport] = useState<SharedDrivesReport | null>(null);
  const [every, setEvery] = useState(true);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const filterId = useId();
  const hintId = useId();

  useEffect(() => {
    let live = true;
    automationApi.sharedDrives(account.id).then((r) => {
      if (!live) return;
      setReport(r);
      setEvery(r.all);
      setChosen(new Set(r.drives.filter((d) => d.selected).map((d) => d.id)));
    }).catch((e: unknown) => { if (live) setError(pickerError(e)); });
    return () => { live = false; };
  }, [account.id]);

  const toggle = (driveId: string, on: boolean) => {
    const next = new Set(chosen);
    if (on) next.add(driveId);
    else next.delete(driveId);
    setChosen(next);
  };

  const listedDrives = report === null ? [] : report.drives.filter((d) => d.listed !== false);
  const unlisted = report === null ? [] : report.drives.filter((d) => d.listed === false);
  const tooMany = !every && chosen.size > MAX_SHARED_DRIVES;
  const save = async () => {
    if (report === null || tooMany) return;
    setBusy(true);
    setError("");
    try {
      const picked = every ? null : listedDrives.filter((d) => chosen.has(d.id)).map((d) => d.id);
      const untick = every ? [] : unlisted.filter((d) => !chosen.has(d.id)).map((d) => d.id);
      const saved = await automationApi.saveSharedDrives(account.id, picked, untick);
      const drives = saved.all ? null : saved.drives;
      onSaved(drives === null
        ? `Saved: every shared drive is read for ${account.account_label}.`
        : drives.length === 0
          ? `Saved: no shared drive is read for ${account.account_label}. Its own drive and files shared with it still are.`
          : `Saved: ${fmtInt(drives.length)} shared ${drives.length === 1 ? "drive is" : "drives are"} read for ${account.account_label}. The next sync picks them up.`);
    } catch (e) {
      setError(pickerError(e));
    } finally {
      setBusy(false);
    }
  };

  const needle = filter.trim().toLowerCase();
  const shown = listedDrives.filter((d) => needle === "" || d.name.toLowerCase().includes(needle) || chosen.has(d.id));

  return (
    <div className="calendar-picker" id={id}>
      {report === null ? (
        error ? null : <div className="skeleton" aria-busy="true" aria-label="Loading the shared drives this account can read"><span /><span /></div>
      ) : (
        <form className="calendar-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <fieldset className="calendar-list" aria-describedby={hintId}>
            <legend>Shared drives to read</legend>
            <label className="checkbox-label calendar-option">
              <input type="radio" name={`${id}-mode`} checked={every} disabled={busy} onChange={() => setEvery(true)} />
              <span className="calendar-name">Every shared drive, including ones added later</span>
            </label>
            <label className="checkbox-label calendar-option">
              <input type="radio" name={`${id}-mode`} checked={!every} disabled={busy} onChange={() => setEvery(false)} />
              <span className="calendar-name">Only the ticked shared drives</span>
            </label>
          </fieldset>
          {report.complete === false && (
            <p className="hint" role="status">
              The list is incomplete: Google lists more shared drives than the {fmtInt(listedDrives.length)} shown. Drives already selected stay selected.
            </p>
          )}
          {!every && (
            <>
              {listedDrives.length > FILTER_FROM && (
                <div className="field calendar-days">
                  <label htmlFor={filterId}>Find a shared drive</label>
                  <input id={filterId} type="search" value={filter} autoComplete="off" spellCheck={false} onChange={(e) => setFilter(e.target.value)} />
                </div>
              )}
              <fieldset className="calendar-list">
                <legend>Ticked shared drives</legend>
                {listedDrives.length === 0 && <p className="empty-note">Google lists no shared drive this account is a member of.</p>}
                {listedDrives.length > 0 && shown.length === 0 && <p className="empty-note">No shared drive matches “{filter.trim()}”.</p>}
                {shown.map((d) => (
                  <label key={d.id} className="checkbox-label calendar-option">
                    <input type="checkbox" checked={chosen.has(d.id)} disabled={busy} onChange={(e) => toggle(d.id, e.target.checked)} />
                    <span className="calendar-name">{d.name}</span>
                  </label>
                ))}
              </fieldset>
              {unlisted.length > 0 && (
                <fieldset className="calendar-list">
                  <legend>Selected, not in the current list</legend>
                  {unlisted.map((d) => (
                    <label key={d.id} className="checkbox-label calendar-option">
                      <input type="checkbox" checked={chosen.has(d.id)} disabled={busy} onChange={(e) => toggle(d.id, e.target.checked)} />
                      <span className="calendar-name">{d.name}</span>
                    </label>
                  ))}
                </fieldset>
              )}
            </>
          )}
          <p className="hint" id={hintId}>
            The account's own drive and files shared with it are always read.
            {every ? "" : ` With none ticked, no shared drive is read; at most ${fmtInt(MAX_SHARED_DRIVES)}.`}
            {" "}Files of a shared drive no longer read leave the brain at the next full relist.
          </p>
          {tooMany && <p className="error-text" role="alert">Tick at most {fmtInt(MAX_SHARED_DRIVES)} shared drives.</p>}
          {error && <p className="error-text" role="alert">{error}</p>}
          <div className="dialog-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy || tooMany}>
              {busy ? "Saving…" : "Save shared drives"}
            </button>
          </div>
        </form>
      )}
      {report === null && error && (
        <>
          <p className="error-text" role="alert">{error}</p>
          <div className="dialog-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>Close</button>
          </div>
        </>
      )}
    </div>
  );
}
