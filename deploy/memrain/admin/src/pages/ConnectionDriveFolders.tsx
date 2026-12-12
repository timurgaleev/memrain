import { useEffect, useId, useState } from "react";
import { automationApi } from "../api-automation.ts";
import { ApiError } from "../lib/passkey-fetch.ts";
import { fmtInt } from "../lib/format.ts";
import type { ConnectorAccountView, DriveFoldersReport, DriveScopeReport } from "../lib/automation.ts";
import { actionError } from "./connection-actions.ts";

/** The server's own sentence for a refusal it explained, else the shared copy. */
function pickerError(e: unknown): string {
  if (e instanceof ApiError && typeof e.body.message === "string" && e.body.message !== "") return e.body.message;
  return actionError(e);
}

interface Crumb { id: string; name: string }
const ROOT: Crumb = { id: "root", name: "My Drive" };

/**
 * The Google Drive folders an account does not index: browse the folder tree
 * from My Drive and tick "Don't index". Saving a changed set lists the drive
 * again; what leaves the brain is held until the owner confirms it here.
 */
export function DriveFolderPicker({ account, id, onClose, onSaved }: {
  account: ConnectorAccountView;
  id: string;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [path, setPath] = useState<Crumb[]>([ROOT]);
  const [report, setReport] = useState<DriveFoldersReport | null>(null);
  const [scope, setScope] = useState<DriveScopeReport | null>(null);
  const [excluded, setExcluded] = useState<Set<string> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const hintId = useId();
  const parent = path[path.length - 1]!;

  useEffect(() => {
    let live = true;
    setReport(null);
    automationApi.driveFolders(account.id, parent.id).then((r) => {
      if (!live) return;
      setReport(r);
      setExcluded((prev) => prev ?? new Set(r.excluded));
    }).catch((e: unknown) => { if (live) setError(pickerError(e)); });
    return () => { live = false; };
  }, [account.id, parent.id]);

  useEffect(() => {
    let live = true;
    automationApi.driveScope(account.id).then((s) => { if (live) setScope(s); }).catch(() => {});
    return () => { live = false; };
  }, [account.id]);

  const toggle = (folderId: string, on: boolean) => {
    const next = new Set(excluded ?? []);
    if (on) next.add(folderId);
    else next.delete(folderId);
    setExcluded(next);
  };

  const max = report?.max ?? 200;
  const tooMany = excluded !== null && excluded.size > max;
  const shownIds = new Set(report?.folders.map((f) => f.id) ?? []);
  const elsewhere = excluded === null ? [] : [...excluded].filter((f) => !shownIds.has(f));

  const save = async () => {
    if (excluded === null || tooMany) return;
    setBusy(true);
    setError("");
    try {
      const saved = await automationApi.saveDriveFolders(account.id, [...excluded]);
      onSaved(!saved.changed
        ? `No change: the same folders are left out for ${account.account_label}.`
        : `Saved: ${fmtInt(saved.folders.length)} ${saved.folders.length === 1 ? "folder is" : "folders are"} left out for ${account.account_label}. The drive is listed again; files that leave are held here until you confirm.`);
    } catch (e) {
      setError(pickerError(e));
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    if (scope === null) return;
    setBusy(true);
    setError("");
    try {
      const done = await automationApi.confirmDriveScope(account.id, scope);
      onSaved(`Confirmed: ${fmtInt(done.confirmed)} items from left-out folders are deleted at the next sync of ${account.account_label}.`);
    } catch (e) {
      setError(pickerError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="calendar-picker" id={id}>
      {scope !== null && scope.held > 0 && (
        <div className="calendar-form" role="status">
          <p className="hint">
            {fmtInt(scope.held)} {scope.held === 1 ? "item is" : "items are"} held after the last folder change: the drive no longer lists them in
            the folders it reads. Nothing is deleted until you confirm.
          </p>
          <p className="hint">
            Files in excluded folders stay in search until you confirm their removal below. To keep them, untick the folder. Only this
            confirm, or unticking the folder and saving, settles them; the account's general Delete and Keep for held items leave them as they are.
          </p>
          <div className="dialog-actions">
            <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={() => void confirm()}>
              Delete {fmtInt(scope.held)} {scope.held === 1 ? "item" : "items"}
            </button>
          </div>
        </div>
      )}
      <form className="calendar-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <nav aria-label="Folder path" className="hint">
          {path.map((c, i) => (
            <span key={c.id}>
              {i > 0 && " / "}
              {i < path.length - 1
                ? <button type="button" className="btn btn-link btn-sm" disabled={busy} onClick={() => setPath(path.slice(0, i + 1))}>{c.name}</button>
                : <strong>{c.name}</strong>}
            </span>
          ))}
        </nav>
        {report === null ? (
          error ? null : <div className="skeleton" aria-busy="true" aria-label="Loading the folders"><span /><span /></div>
        ) : (
          <fieldset className="calendar-list" aria-describedby={hintId}>
            <legend>Folders in {parent.name}</legend>
            {report.folders.length === 0 && <p className="empty-note">No folders here.</p>}
            {report.folders.map((f) => (
              <div key={f.id} className="calendar-option">
                <label className="checkbox-label">
                  <input type="checkbox" checked={excluded?.has(f.id) ?? f.excluded} disabled={busy} onChange={(e) => toggle(f.id, e.target.checked)} />
                  <span className="calendar-name">Don't index {f.name}</span>
                </label>
                {!excluded?.has(f.id) && (
                  <button type="button" className="btn btn-secondary btn-sm" disabled={busy} aria-label={`Open ${f.name}`}
                    onClick={() => setPath([...path, { id: f.id, name: f.name }])}>
                    Open
                  </button>
                )}
              </div>
            ))}
            {report.complete === false && <p className="hint" role="status">Only the first {fmtInt(report.folders.length)} folders are shown.</p>}
          </fieldset>
        )}
        {elsewhere.length > 0 && (
          <fieldset className="calendar-list">
            <legend>Left out, in other folders</legend>
            {elsewhere.map((f) => (
              <label key={f} className="checkbox-label calendar-option">
                <input type="checkbox" checked disabled={busy} onChange={(e) => toggle(f, e.target.checked)} />
                <span className="calendar-name">{f}</span>
              </label>
            ))}
          </fieldset>
        )}
        <p className="hint" id={hintId}>
          Files in a left-out folder, and in its subfolders, are not indexed; a file also placed in another folder still is. At most {fmtInt(max)} folders.
          {" "}Files in excluded folders stay in search until you confirm their removal below. To keep them, untick the folder.
        </p>
        {tooMany && <p className="error-text" role="alert">Leave out at most {fmtInt(max)} folders.</p>}
        {error && <p className="error-text" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy || tooMany || excluded === null}>
            {busy ? "Saving…" : "Save folders"}
          </button>
        </div>
      </form>
    </div>
  );
}
