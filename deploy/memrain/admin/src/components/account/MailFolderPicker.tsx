import { useState } from "react";
import { useAsync } from "../../hooks.ts";
import { plural } from "../../lib/accounts.ts";
import { fmtInt } from "../../lib/format.ts";
import { InfoTip } from "../InfoTip.tsx";
import { useListFilter } from "../ListFilter.tsx";
import { Question } from "./LeaveOut.tsx";
import { LoadFailed, PickerForm, PickerFrame, Skeleton, type PickerProps } from "./PickerFrame.tsx";

interface Folder { id: string; name: string; children: number }
interface Chosen { id: string; name: string | null; deleted: boolean; stored: number; only: number }
interface Top { folders: Folder[]; complete: boolean; max: number; selected: Chosen[]; unplaced: number }
interface Below { folders: Folder[]; complete: boolean }

/** Which folders of an Outlook mailbox are read, Archive and the person's own ones included. */
export function MailFolderPicker(p: PickerProps) {
  const [notice, setNotice] = useState("");
  return (
    <PickerFrame
      id={p.id} calls={p.calls} reloadOn={p.account.id} loading="Loading the mail folders" onClose={p.onClose}
      load={() => p.calls.get<Top>(p.account.id, "mail-folders")}
    >
      {(top, reload) => (
        <MailFolderForm {...p} top={top} notice={notice} onOutdated={() => { setNotice("The folders were changed meanwhile. Check them and choose again."); reload(); }} />
      )}
    </PickerFrame>
  );
}

function MailFolderForm({ account, calls, top, notice, onOutdated, onClose, onSaved }: PickerProps & { top: Top; notice: string; onOutdated: () => void }) {
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(top.selected.map((s) => s.id)));
  // The folders whose level was opened: a chosen one that is not among them is listed apart.
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set(top.folders.map((f) => f.id)));
  const [asked, setAsked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const stock = new Map(top.selected.map((s) => [s.id, s]));
  const elsewhere = top.selected.filter((s) => !seen.has(s.id));
  const leaving = top.selected.filter((s) => !chosen.has(s.id));
  const over = chosen.size > top.max;
  const frozen = busy || asked;

  const toggle = (id: string, on: boolean) => {
    const next = new Set(chosen);
    if (on) next.add(id);
    else next.delete(id);
    setChosen(next);
  };
  const store = async (left_out: "keep" | "remove" | null) => {
    setBusy(true);
    setError("");
    try {
      const { folders } = await calls.send<{ folders: string[] }>(account.id, "mail-folders", { folders: [...chosen], ...(left_out === null ? {} : { left_out }) });
      const about = !asked ? "" : left_out === "remove" ? " The next sync removes the mail that was only in the folders you left out." : " The mail already stored stays.";
      const start = folders.length === 0 || about !== "" ? "" : account.enabled ? " The next sync picks them up." : " Turn its sync on to start.";
      onSaved(`Saved: ${folders.length === 0 ? "no mail folder is" : plural(folders.length, "mail folder is", "mail folders are")} read for ${account.label}.${about}${start}`);
    } catch (e) {
      const code = calls.codeOf(e);
      // The server counts the folders a save drops. Another number than unticked here: they were changed elsewhere.
      if (code === "account_changed" || (code === "left_out_required" && calls.bodyOf(e).dropped !== leaving.length)) onOutdated();
      else if (code === "left_out_required" && left_out === null) {
        // Asked only when mail of a folder that is left out may be stored.
        if (leaving.some((s) => s.stored > 0) || top.unplaced > 0) setAsked(true);
        else await store("keep");
      } else {
        setAsked(false);
        setError(calls.errorText(e));
      }
    } finally {
      setBusy(false);
    }
  };
  const row = (id: string, name: string) => {
    const s = stock.get(id);
    const note = [s?.deleted ? "deleted in Outlook" : null, s && s.stored > 0 ? plural(s.stored, "conversation stored", "conversations stored") : null].filter(Boolean).join(", ");
    return (
      <label className="checkbox-label calendar-option">
        <input type="checkbox" checked={chosen.has(id)} onChange={(e) => toggle(id, e.target.checked)} />
        <span className="calendar-name">{name}</span>
        {note && <span className="muted small">{note}</span>}
      </label>
    );
  };

  return (
    <PickerForm onSave={() => { if (!over && !frozen) void store(null); }}>
      {notice && <div className="notice" role="status">{notice}</div>}
      <fieldset className="calendar-list" disabled={frozen} aria-label="Mail folders to read">
        <legend>
          Mail folders to read{" "}
          <InfoTip label="mail folders">
            Only the ticked folders are read, at most {fmtInt(top.max)}. A folder below a ticked one is read only when it is ticked itself. Mail you
            file into another folder later stays in Memrain.
          </InfoTip>
        </legend>
        <Folders folders={top.folders} complete={top.complete} row={row} below={(id) => calls.get<Below>(account.id, `mail-folders?parent=${encodeURIComponent(id)}`)}
          errorText={calls.errorText} onSeen={(ids) => setSeen((s) => new Set([...s, ...ids]))} />
      </fieldset>
      {elsewhere.length > 0 && (
        <fieldset className="calendar-list" disabled={frozen} aria-label="Read, in other places">
          <legend>Read, in other places</legend>
          {elsewhere.map((s) => <div key={s.id}>{row(s.id, s.name ?? "Folder without a name")}</div>)}
        </fieldset>
      )}
      <p className="hint" role="status">{fmtInt(chosen.size)} of at most {fmtInt(top.max)} folders ticked.</p>
      {over && <p className="error-text" role="alert">Tick at most {fmtInt(top.max)} mail folders.</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
      {asked ? (
        <Question actions={
          <>
            <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void store("keep")}>Keep the mail</button>
            <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={() => void store("remove")}>Remove the mail</button>
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => setAsked(false)}>Back</button>
          </>
        }>
          <p>
            {leaving.length === 1 ? `“${leaving[0]!.name ?? "The folder"}” will` : "These folders will"} not be read any more. What about the mail already stored?{" "}
            <InfoTip label="keeping or removing mail">
              Kept mail stays in search. Removed mail goes at the next sync, unless another folder you read holds it too. It can be brought back
              for 30 days, also by ticking the folder here again. Facts read from it go with it.
            </InfoTip>
          </p>
          {leaving.some((s) => s.stored > 0) && (
            <ul className="leave-list">
              {leaving.filter((s) => s.stored > 0).map((s) => (
                <li key={s.id}>{s.name ?? "Folder"}: {plural(s.stored, "conversation", "conversations")}{s.only < s.stored ? `, ${fmtInt(s.only)} of them only here` : ""}</li>
              ))}
            </ul>
          )}
          {top.unplaced > 0 && <p className="muted small">{plural(top.unplaced, "older conversation is", "older conversations are")} not sorted by folder yet; the next sync does that first.</p>}
        </Question>
      ) : (
        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy || over}>{busy ? "Saving…" : "Save mail folders"}</button>
        </div>
      )}
    </PickerForm>
  );
}

interface LevelProps {
  row: (id: string, name: string) => React.ReactNode;
  below: (id: string) => Promise<Below>;
  errorText: (e: unknown) => string;
  onSeen: (ids: string[]) => void;
}

/** One level of the folder tree; a folder's own level loads when it is opened. */
function Folders({ folders, complete, ...p }: LevelProps & Below) {
  const { shown, search, more } = useListFilter(folders, "Find a folder", (f) => f.name);
  return (
    <>
      {search}
      {folders.length === 0 && <p className="empty-note">No folders here.</p>}
      <ul className="folder-tree">{shown.map((f) => <FolderItem key={f.id} folder={f} {...p} />)}</ul>
      {more && <div>{more}</div>}
      {!complete && <p className="hint" role="status">Only the first {fmtInt(folders.length)} folders are shown.</p>}
    </>
  );
}

function FolderItem({ folder: f, ...p }: LevelProps & { folder: Folder }) {
  const [open, setOpen] = useState(false);
  return (
    <li>
      <div className="folder-row">
        {p.row(f.id, f.name)}
        {f.children > 0 && (
          <button type="button" className="btn btn-secondary btn-sm" aria-expanded={open} aria-label={`Folders in ${f.name}`} onClick={() => setOpen(!open)}>
            {open ? "Close" : plural(f.children, "folder", "folders")}
          </button>
        )}
      </div>
      {open && <OpenFolder id={f.id} name={f.name} {...p} />}
    </li>
  );
}

function OpenFolder({ id, name, ...p }: LevelProps & { id: string; name: string }) {
  const state = useAsync(async () => {
    const level = await p.below(id);
    p.onSeen(level.folders.map((f) => f.id));
    return level;
  }, [id]);
  if (state.data !== null) return <Folders {...state.data} {...p} />;
  return state.status === "error" ? <LoadFailed error={p.errorText(state.error)} onRetry={state.reload} /> : <Skeleton label={`Loading the folders in ${name}`} />;
}
