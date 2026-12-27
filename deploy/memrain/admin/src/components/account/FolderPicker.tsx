import { useEffect, useRef, useState } from "react";
import { useAsync } from "../../hooks.ts";
import { plural } from "../../lib/accounts.ts";
import { fmtInt } from "../../lib/format.ts";
import { InfoTip } from "../InfoTip.tsx";
import { useListFilter } from "../ListFilter.tsx";
import { LoadFailed, PickerForm, PickerFrame, Skeleton, type PickerProps } from "./PickerFrame.tsx";

/** A folder or a drive on the way to the one shown. */
interface Crumb { key: string; name: string }
interface Folder extends Crumb { excluded: boolean; note?: string }
interface Level {
  /** Where Google Drive or Microsoft lists drives first, they are only opened, never left out as a whole. */
  drives: boolean;
  folders: Folder[];
  complete: boolean;
}
interface Answer {
  drives?: Array<Crumb & { service: string; site?: string }>;
  folders?: Array<{ id?: string; key?: string; name: string; excluded: boolean }>;
  complete?: boolean;
  excluded: string[];
  max: number;
}
/** What the last folder change holds until it is confirmed; `ready` is false while the next sync still has to look. */
interface Scope { revision: number; excluded: string[]; ready: boolean; held: number; digest: string | null }

const PATHS = {
  "drive-folders": { list: "drive-folders", scope: "drive-scope", root: { key: "root", name: "My Drive" } as Crumb | null },
  "ms-folders": { list: "ms-folders", scope: "ms-scope", root: null },
};
const SERVICES: Record<string, string> = { onedrive: "OneDrive", sharepoint: "SharePoint" };

/**
 * Folders whose files are not read, in Google Drive, OneDrive or SharePoint,
 * in two steps: tick folders and save; the next sync finds which stored files
 * that removes, and they go only once their number was shown here and
 * confirmed.
 */
export function FolderPicker({ kind, ...p }: PickerProps & { kind: keyof typeof PATHS }) {
  const { account, calls } = p;
  const paths = PATHS[kind];
  const load = async () => {
    const [top, scope] = await Promise.all([
      calls.get<Answer>(account.id, paths.root === null ? paths.list : `${paths.list}?parent=${paths.root.key}`),
      calls.get<Scope>(account.id, paths.scope),
    ]);
    return { top, scope };
  };
  return (
    <PickerFrame id={p.id} calls={calls} load={load} reloadOn={`${account.id}/${kind}`} loading="Loading the folders" onClose={p.onClose}>
      {({ top, scope }) => (
        <>
          <Held account={account} calls={calls} first={scope} path={paths.scope} />
          <FolderForm {...p} top={top} root={paths.root} path={paths.list} />
        </>
      )}
    </PickerFrame>
  );
}

const levelOf = (r: Answer): Level => ({
  drives: r.drives !== undefined,
  folders: r.drives?.map((d) => ({ key: d.key, name: d.name, excluded: false, note: [d.site, SERVICES[d.service] ?? d.service].filter(Boolean).join(" · ") }))
    ?? (r.folders ?? []).map((f) => ({ key: (f.key ?? f.id)!, name: f.name, excluded: f.excluded })),
  complete: r.complete !== false,
});

/** The button that had the focus is gone: what it did gets it. One function, so a later render does not take it again. */
const takeFocus = (e: HTMLElement | null) => e?.focus();

/** The second step: how many files of the left-out folders wait for a yes, or that the next sync still has to look. */
function Held({ account, calls, first, path }: Pick<PickerProps, "account" | "calls"> & { first: Scope; path: string }) {
  const [scope, setScope] = useState(first);
  const [stale, setStale] = useState(false);
  const [done, setDone] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const confirm = async () => {
    setBusy(true);
    setError("");
    setStale(false);
    try {
      const r = await calls.send<{ confirmed: number }>(account.id, `${path}/confirm`, { revision: scope.revision, count: scope.held, digest: scope.digest });
      // Said here, not by closing the picker: folders ticked below and not saved yet stay ticked.
      setDone(`Confirmed: ${plural(r.confirmed, "file", "files")} from left-out folders go at the next sync of ${account.label}.`);
    } catch (e) {
      try {
        if (calls.codeOf(e) !== "stale_preview") throw e;
        setScope(await calls.get<Scope>(account.id, path));
        setStale(true);
      } catch (e2) {
        setError(calls.errorText(e2));
      }
    } finally {
      setBusy(false);
    }
  };
  if (done !== "") return <div className="notice" role="status" tabIndex={-1} ref={takeFocus}>{done}</div>;
  if (scope.held === 0) {
    if (scope.revision > 0 && !scope.ready) {
      return (
        <div className="notice" role="status">
          {account.enabled ? "The next sync checks" : "Once this account's sync is on, it checks"} which files the folder change removes. Come back
          after it: the number shows here, and nothing goes before you say yes.
        </div>
      );
    }
    return stale ? <div className="notice" role="status">The folders changed meanwhile, and no file waits for your yes now.</div> : null;
  }
  return (
    <div className="warning-bar account-attention" role="group" aria-label="Files of left-out folders">
      <div>
        {stale && <p role="alert">The number changed while you were looking. Check it and confirm again.</p>}
        <span>
          {plural(scope.held, "file is", "files are")} in folders you left out. {scope.held === 1 ? "It stays" : "They stay"} in search until you say yes.{" "}
          <InfoTip label="files of left-out folders">
            Saying yes removes them from Memrain at the next sync; at {path === "drive-scope" ? "Google" : "Microsoft"} nothing changes. To keep
            them, untick the folder below and save.
          </InfoTip>
        </span>
        {error && <p className="error-text" role="alert">{error}</p>}
      </div>
      <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={() => void confirm()}>Remove {plural(scope.held, "file", "files")}</button>
    </div>
  );
}

/** The first step: the folder tree, one level at a time, and the whole set that is left out. */
function FolderForm({ account, calls, top, root, path, onClose, onSaved }: PickerProps & { top: Answer; root: Crumb | null; path: string }) {
  const start = root ?? { key: "", name: "Drives" };
  const [crumbs, setCrumbs] = useState<Crumb[]>([start]);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(() => new Set(top.excluded));
  // The server knows a left-out folder by its id; its name shows once its level was open here.
  const [names, setNames] = useState<ReadonlyMap<string, string>>(() => new Map(levelOf(top).folders.map((f) => [f.key, f.name])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const here = crumbs[crumbs.length - 1]!;
  const level = useAsync(async () => {
    const l = levelOf(crumbs.length === 1 ? top : await calls.get<Answer>(account.id, `${path}?parent=${encodeURIComponent(here.key)}`));
    setNames((known) => new Map([...known, ...l.folders.map((f): [string, string] => [f.key, f.name])]));
    return l;
  }, [here.key]);

  // Opening a folder takes away the button that had the focus: the new level gets it.
  const shown = useRef<HTMLDivElement>(null);
  const was = useRef(here.key);
  useEffect(() => {
    if (was.current !== here.key) shown.current?.focus();
    was.current = here.key;
  }, [here.key]);

  const toggle = (key: string, out: boolean) => {
    const next = new Set(excluded);
    if (out) next.add(key);
    else next.delete(key);
    setExcluded(next);
  };
  const over = excluded.size > top.max;
  const elsewhere = [...excluded].filter((k) => !level.data?.folders.some((f) => f.key === k));

  const save = async () => {
    setBusy(true);
    setError("");
    try {
      const more = [...excluded].some((k) => !top.excluded.includes(k));
      const r = await calls.send<{ folders: string[]; changed: boolean }>(account.id, path, { folders: [...excluded] });
      onSaved(!r.changed ? `No change: the same folders are left out for ${account.label}.`
        : `Saved: ${r.folders.length === 0 ? "no folder is" : plural(r.folders.length, "folder is", "folders are")} left out for ${account.label}. ${account.enabled ? "The next sync" : "Once its sync is on, it"} ${more ? "checks which stored files that removes; you confirm them here" : "reads what you took back"}.`);
    } catch (e) {
      setError(calls.errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <PickerForm onSave={() => { if (!busy && !over) void save(); }}>
      {crumbs.length > 1 && (
        <nav aria-label="Folder path" className="folder-path">
          {crumbs.map((c, i) => (i < crumbs.length - 1
            ? <span key={c.key}><button type="button" className="btn-link" disabled={busy} onClick={() => setCrumbs(crumbs.slice(0, i + 1))}>{c.name}</button> / </span>
            : <strong key={c.key} aria-current="page">{c.name}</strong>))}
        </nav>
      )}
      <div className="folder-level" role="group" aria-label={`Folders in ${here.name}`} tabIndex={-1} ref={shown}>
        {level.data === null ? (level.status === "error"
          ? <LoadFailed error={calls.errorText(level.error)} onRetry={level.reload} />
          : <Skeleton label="Loading the folders" />
        ) : (
          <FolderList key={here.key} level={level.data} where={here.name} excluded={excluded} busy={busy} onToggle={toggle} onOpen={(f) => setCrumbs([...crumbs, { key: f.key, name: f.name }])} />
        )}
      </div>
      {elsewhere.length > 0 && (
        <fieldset className="calendar-list" disabled={busy} aria-label="Left out, in other places">
          <legend>Left out, in other places</legend>
          {elsewhere.map((k) => (
            <label key={k} className="checkbox-label calendar-option">
              <input type="checkbox" checked onChange={() => toggle(k, false)} />
              {names.has(k) ? <span className="calendar-name">{names.get(k)}</span> : <><span className="calendar-name">Folder</span><span className="muted small site-url mono">{k}</span></>}
            </label>
          ))}
        </fieldset>
      )}
      {over && <p className="error-text" role="alert">Leave out at most {fmtInt(top.max)} folders.</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={onClose}>Cancel</button>
        <button type="submit" className="btn btn-primary btn-sm" disabled={busy || over}>{busy ? "Saving…" : "Save folders"}</button>
      </div>
    </PickerForm>
  );
}

function FolderList({ level, where, excluded, busy, onToggle, onOpen }: {
  level: Level;
  where: string;
  excluded: ReadonlySet<string>;
  busy: boolean;
  onToggle: (key: string, out: boolean) => void;
  onOpen: (f: Folder) => void;
}) {
  const { shown, search, more } = useListFilter(level.folders, level.drives ? "Find a drive" : "Find a folder", (f) => `${f.name} ${f.note ?? ""}`);
  const legend = level.drives ? "Open a drive to leave out its folders" : `Tick the folders in ${where} to leave out`;
  return (
    <>
      {search}
      <fieldset className="calendar-list" disabled={busy} aria-label={legend}>
        <legend>
          {legend}{" "}
          <InfoTip label="leaving out folders">
            Files in a left-out folder and in the folders below it are not read. Files already stored stay in search until you confirm, after the
            next sync, that they go.
          </InfoTip>
        </legend>
        {level.folders.length === 0 && <p className="empty-note">{level.drives ? "Microsoft lists no drive this account can read." : "No folders here."}</p>}
        {shown.map((f) => (
          <div key={f.key} className="folder-row">
            {level.drives ? <span className="calendar-name">{f.name} <span className="muted small">{f.note}</span></span> : (
              <label className="checkbox-label calendar-option">
                <input type="checkbox" checked={excluded.has(f.key)} onChange={(e) => onToggle(f.key, e.target.checked)} />
                <span className="calendar-name">{f.name}</span>
              </label>
            )}
            {!excluded.has(f.key) && <button type="button" className="btn btn-secondary btn-sm" aria-label={`Open ${f.name}${f.note === undefined ? "" : `, ${f.note}`}`} onClick={() => onOpen(f)}>Open</button>}
          </div>
        ))}
        {!level.complete && <p className="hint" role="status">Only the first {fmtInt(level.folders.length)} folders are shown.</p>}
      </fieldset>
      {more && <div>{more}</div>}
    </>
  );
}
