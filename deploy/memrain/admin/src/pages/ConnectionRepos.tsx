import { useEffect, useId, useState } from "react";
import { automationApi } from "../api-automation.ts";
import { ApiError } from "../lib/passkey-fetch.ts";
import { fmtInt } from "../lib/format.ts";
import { repoLabel, type ConnectorAccountView, type ReposReport } from "../lib/automation.ts";
import { actionError } from "./connection-actions.ts";

/** Past this many repositories the list gets a filter field. */
const FILTER_FROM = 12;

/** The server's own sentence for a refusal it explained, else the shared copy. */
function pickerError(e: unknown): string {
  if (e instanceof ApiError && typeof e.body.message === "string" && e.body.message !== "") return e.body.message;
  return actionError(e);
}

/**
 * Which repositories the owner's own GitHub account reads. The list comes
 * from GitHub with the account's own token; only ticked ones are read.
 */
export function RepoPicker({ account, id, onClose, onSaved }: {
  account: ConnectorAccountView;
  id: string;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [report, setReport] = useState<ReposReport | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const filterId = useId();

  useEffect(() => {
    let live = true;
    automationApi.githubRepos(account.id).then((r) => {
      if (!live) return;
      setReport(r);
      setChosen(new Set(r.repos.filter((x) => x.selected).map((x) => x.full_name)));
    }).catch((e: unknown) => { if (live) setError(pickerError(e)); });
    return () => { live = false; };
  }, [account.id]);

  const toggle = (name: string, on: boolean) => {
    const next = new Set(chosen);
    if (on) next.add(name);
    else next.delete(name);
    setChosen(next);
  };
  const tooMany = report !== null && chosen.size > report.max;
  const save = async () => {
    if (tooMany) return;
    setBusy(true);
    setError("");
    try {
      const { repos } = await automationApi.saveGithubRepos(account.id, [...chosen]);
      onSaved(repos.length === 0
        ? `Saved: ${account.account_label} reads no repository.`
        : `Saved: ${account.account_label} reads ${fmtInt(repos.length)} ${repos.length === 1 ? "repository" : "repositories"}.`);
    } catch (e) {
      setError(pickerError(e));
    } finally {
      setBusy(false);
    }
  };

  if (report === null) {
    return (
      <div className="calendar-picker" id={id}>
        {error ? (
          <>
            <p className="error-text" role="alert">{error}</p>
            <div className="dialog-actions"><button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>Close</button></div>
          </>
        ) : <div className="skeleton" aria-busy="true" aria-label="Loading the GitHub repositories"><span /><span /></div>}
      </div>
    );
  }
  const needle = filter.trim().toLowerCase();
  const shown = report.repos.filter((r) => needle === "" || r.full_name.toLowerCase().includes(needle));
  return (
    <div className="calendar-picker" id={id}>
      <form className="calendar-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <p className="hint">Tick up to {fmtInt(report.max)} repositories. Their issues and pull requests sync into <span className="mono">{account.source_id}</span>.</p>
        {report.partial === true && <p className="hint" role="status">GitHub was slow to list everything; the first {fmtInt(report.repos.length)} are shown. Open the list again in a minute for the rest.</p>}
        {!report.complete && report.partial !== true && <p className="hint" role="status">The token reads more repositories than are listed; the first {fmtInt(report.repos.length)} are shown.</p>}
        {report.repos.length > FILTER_FROM && (
          <div className="field calendar-days">
            <label htmlFor={filterId}>Find a repository</label>
            <input id={filterId} type="search" value={filter} autoComplete="off" spellCheck={false} onChange={(e) => setFilter(e.target.value)} />
          </div>
        )}
        <fieldset className="calendar-list">
          <legend>Repositories to read</legend>
          {report.repos.length === 0 && (
            <p className="empty-note">GitHub lists no repository for this token. On GitHub, give the token access to the repositories you want, then open this list again.</p>
          )}
          {shown.map((r) => (
            <label key={r.full_name} className="checkbox-label calendar-option">
              <input type="checkbox" checked={chosen.has(r.full_name)} disabled={busy} onChange={(e) => toggle(r.full_name, e.target.checked)} />
              {repoLabel(r)}
            </label>
          ))}
        </fieldset>
        {tooMany && <p className="error-text" role="alert">Choose at most {fmtInt(report.max)} repositories.</p>}
        {error && <p className="error-text" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy || tooMany}>{busy ? "Saving…" : "Save"}</button>
        </div>
      </form>
    </div>
  );
}
