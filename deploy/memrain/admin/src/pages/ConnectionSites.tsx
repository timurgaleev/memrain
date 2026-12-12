import { useEffect, useId, useState } from "react";
import { automationApi } from "../api-automation.ts";
import { ApiError } from "../lib/passkey-fetch.ts";
import { fmtInt } from "../lib/format.ts";
import { MAX_SHAREPOINT_SITES, type ConnectorAccountView, type SharepointSitesReport } from "../lib/automation.ts";
import { actionError } from "./connection-actions.ts";

/** Past this many sites the list gets a filter field. */
const FILTER_FROM = 12;

/** The server's own sentence for a refusal it explained, else the shared copy. */
function pickerError(e: unknown): string {
  if (e instanceof ApiError && typeof e.body.message === "string" && e.body.message !== "") return e.body.message;
  return actionError(e);
}

/**
 * Which SharePoint sites a Microsoft account reads. The list comes from
 * Microsoft's site search with the account's own access; a site left unticked
 * is not read at all.
 */
export function SitePicker({ account, id, onClose, onSaved }: {
  account: ConnectorAccountView;
  id: string;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [report, setReport] = useState<SharepointSitesReport | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const filterId = useId();
  const hintId = useId();

  useEffect(() => {
    let live = true;
    automationApi.sharepointSites(account.id).then((r) => {
      if (!live) return;
      setReport(r);
      setChosen(new Set(r.sites.filter((s) => s.selected).map((s) => s.id)));
    }).catch((e: unknown) => { if (live) setError(pickerError(e)); });
    return () => { live = false; };
  }, [account.id]);

  const toggle = (siteId: string, on: boolean) => {
    const next = new Set(chosen);
    if (on) next.add(siteId);
    else next.delete(siteId);
    setChosen(next);
  };

  const listedSites = report === null ? [] : report.sites.filter((s) => s.listed !== false);
  const unlisted = report === null ? [] : report.sites.filter((s) => s.listed === false);
  const tooMany = chosen.size > MAX_SHAREPOINT_SITES;
  const save = async () => {
    if (report === null || tooMany) return;
    setBusy(true);
    setError("");
    try {
      const picked = listedSites.filter((s) => chosen.has(s.id)).map((s) => s.id);
      const untick = unlisted.filter((s) => !chosen.has(s.id)).map((s) => s.id);
      const { sites } = await automationApi.saveSharepointSites(account.id, picked, untick);
      onSaved(sites.length === 0
        ? `Saved: no SharePoint site is read for ${account.account_label}.`
        : `Saved: ${fmtInt(sites.length)} SharePoint ${sites.length === 1 ? "site is" : "sites are"} read for ${account.account_label}. The next sync picks them up.`);
    } catch (e) {
      setError(pickerError(e));
    } finally {
      setBusy(false);
    }
  };

  const needle = filter.trim().toLowerCase();
  const shown = listedSites.filter((s) => needle === "" || s.name.toLowerCase().includes(needle) || (s.web_url ?? "").toLowerCase().includes(needle) || chosen.has(s.id));

  return (
    <div className="calendar-picker" id={id}>
      {report === null ? (
        error ? null : <div className="skeleton" aria-busy="true" aria-label="Loading the SharePoint sites this account can read"><span /><span /></div>
      ) : (
        <form className="calendar-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          {report.complete === false && (
            <p className="hint" role="status">
              The list is incomplete: Microsoft finds more sites than the {fmtInt(listedSites.length)} shown. Sites already selected stay selected.
            </p>
          )}
          {listedSites.length > FILTER_FROM && (
            <div className="field calendar-days">
              <label htmlFor={filterId}>Find a site</label>
              <input id={filterId} type="search" value={filter} autoComplete="off" spellCheck={false} onChange={(e) => setFilter(e.target.value)} />
            </div>
          )}
          <fieldset className="calendar-list" aria-describedby={hintId}>
            <legend>SharePoint sites to read</legend>
            {listedSites.length === 0 && <p className="empty-note">Microsoft lists no SharePoint site this account can read.</p>}
            {listedSites.length > 0 && shown.length === 0 && <p className="empty-note">No site matches “{filter.trim()}”.</p>}
            {shown.map((s) => (
              <label key={s.id} className="checkbox-label calendar-option">
                <input type="checkbox" checked={chosen.has(s.id)} disabled={busy} onChange={(e) => toggle(s.id, e.target.checked)} />
                <span className="calendar-name">{s.name}</span>
                {s.web_url !== null && <span className="muted small site-url">{s.web_url}</span>}
              </label>
            ))}
          </fieldset>
          {unlisted.length > 0 && (
            <fieldset className="calendar-list">
              <legend>Selected, not in the current list</legend>
              {unlisted.map((s) => (
                <label key={s.id} className="checkbox-label calendar-option">
                  <input type="checkbox" checked={chosen.has(s.id)} disabled={busy} onChange={(e) => toggle(s.id, e.target.checked)} />
                  <span className="calendar-name">{s.name}</span>
                </label>
              ))}
            </fieldset>
          )}
          <p className="hint" id={hintId}>
            Only the sites you tick are read, at most {fmtInt(MAX_SHAREPOINT_SITES)}.
          </p>
          {tooMany && <p className="error-text" role="alert">Tick at most {fmtInt(MAX_SHAREPOINT_SITES)} sites.</p>}
          {error && <p className="error-text" role="alert">{error}</p>}
          <div className="dialog-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy || tooMany}>
              {busy ? "Saving…" : "Save sites"}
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
