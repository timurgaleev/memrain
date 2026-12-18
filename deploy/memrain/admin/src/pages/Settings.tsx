import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { settingsApi } from "../api-settings.ts";
import { useAsync } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { SettingRow, type SettingRowActions } from "../components/SettingRow.tsx";
import { RestartBanner } from "../components/RestartBanner.tsx";
import { SystemBlock } from "../components/SystemBlock.tsx";
import { Toast, type ToastSpec } from "../components/Toast.tsx";
import { buildHash } from "../lib/route.ts";
import {
  auditChange,
  filterSettings,
  groupSettings,
  relatedHits,
  type SettingsAuditEntry,
  type SettingsFilter,
  type SettingsReport,
  type SettingView, plainLabel } from "../lib/settings.ts";

let toastSeq = 0;

const FILTERS: { id: SettingsFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "changed", label: "Changed from default" },
  { id: "locked", label: "Locked" },
  { id: "pending", label: "Pending restart" },
];

type View = "settings" | "history";


/**
 * `param`: a setting key, from a "Change history" link on another page, or
 * `q=<text>` to open the settings with their search set to it (a Features card's row).
 */
export function SettingsPage({ param = null }: { param?: string | null }) {
  const report = useAsync<SettingsReport>((signal) => settingsApi.list(signal), []);
  const find = param?.startsWith("q=") ? param.slice(2) : null;
  const [view, setView] = useState<View>(param && find === null ? "history" : "settings");
  const [historyKey, setHistoryKey] = useState(find === null ? param ?? "" : "");
  const [toast, setToast] = useState<ToastSpec | null>(null);
  const closeToast = useCallback(() => setToast(null), []);
  const { reload } = report;
  const actions = useMemo<SettingRowActions>(() => ({
    onSaved: (message) => { setToast({ id: ++toastSeq, message }); reload(); },
    onReload: reload,
    onHistory: (key) => { setHistoryKey(key); setView("history"); },
  }), [reload]);

  return (
    <>
      <div className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">
            Settings{" "}
            <InfoTip label="Settings">
              Change one here or with <code>memrain config set</code> on the server; most changes apply when Memrain restarts.
              Security guards can only be tightened here.
            </InfoTip>
          </h1>
          <PageIntro>Every setting Memrain reads, what it is set to now and where that value comes from.</PageIntro>
        </div>
      </div>
      {report.data && <SystemBlock report={report.data} />}
      <div className="tabs" role="tablist" aria-label="Settings views">
        <button type="button" role="tab" className={`tab${view === "settings" ? " active" : ""}`} aria-selected={view === "settings"} onClick={() => setView("settings")}>
          Settings
        </button>
        <button type="button" role="tab" className={`tab${view === "history" ? " active" : ""}`} aria-selected={view === "history"} onClick={() => setView("history")}>
          Change history
        </button>
      </div>
      {view === "settings"
        ? <Section state={report}>{(r) => <SettingsBody report={r} actions={actions} initialQuery={find ?? ""} />}</Section>
        : <SettingsHistory keyFilter={historyKey} onKeyFilter={setHistoryKey} settings={report.data?.settings ?? []} />}
      <Toast toast={toast} onClose={closeToast} />
    </>
  );
}

function SettingsBody({ report, actions, initialQuery }: { report: SettingsReport; actions: SettingRowActions; initialQuery: string }) {
  const [query, setQuery] = useState(initialQuery);
  const [filter, setFilter] = useState<SettingsFilter>("all");
  const searchId = useId();
  const all = report.settings;
  const shown = useMemo(() => filterSettings(all, filter, query), [all, filter, query]);
  const groups = useMemo(() => groupSettings(shown), [shown]);
  const related = relatedHits(query);
  const narrowed = query.trim() !== "" || filter !== "all";
  const filterCount = (f: SettingsFilter) => filterSettings(all, f, "").length;

  return (
    <>
      {report.database === "unavailable" && (
        <div className="warning-bar" role="alert">
          The database could not be read, so stored settings are missing below and nothing can be changed. What you see
          comes from the server environment and the built-in defaults.
        </div>
      )}
      {report.database === "disabled" && (
        <div className="warning-bar" role="status">
          The server environment turns stored settings off (MEMRAIN_NO_DB_CONFIG=1), so database values below are
          shown but not applied.
        </div>
      )}
      <RestartBanner report={report} />


      <div className="settings-tools">
        <div className="settings-search">
          <label htmlFor={searchId}>Search settings</label>
          <input
            id={searchId}
            type="search"
            value={query}
            placeholder="Name, key or what it does"
            autoComplete="off"
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="settings-filters" role="group" aria-label="Show">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              className="settings-filter"
              aria-pressed={filter === f.id}
              onClick={() => setFilter(f.id)}
            >
              {f.label} <span className="num">{filterCount(f.id)}</span>
            </button>
          ))}
        </div>
      </div>

      {related.length > 0 && (
        <section className="panel settings-related" aria-label="Elsewhere in the admin">
          {related.map((h) => (
            <p key={h.title}>
              <a href={buildHash({ name: h.route, param: null })}>{h.title}</a> — {h.note}
            </p>
          ))}
        </section>
      )}

      {groups.length === 0 ? (
        <div className="empty-note">
          {query.trim() !== "" ? <>No settings match “{query.trim()}”. </> : "No settings in this view. "}
          <button type="button" className="btn-link" onClick={() => { setQuery(""); setFilter("all"); }}>Show all settings</button>
        </div>
      ) : (
        groups.map((g) => (
          <SettingGroupView
            key={`${g.id}:${narrowed}`}
            title={g.title}
            items={report.database === "unavailable" ? g.items.map((s) => ({ ...s, locked: true })) : g.items}
            open={narrowed}
            actions={actions}
          />
        ))
      )}
    </>
  );
}

function SettingGroupView({ title, items, open, actions }: { title: string; items: SettingView[]; open: boolean; actions: SettingRowActions }) {
  const changed = items.filter((s) => s.origin === "db" || s.origin === "env").length;
  return (
    <details className="settings-group" open={open || undefined}>
      <summary>
        <span className="settings-group-title">{title}</span>
        <span className="settings-group-meta">
          {items.length} {items.length === 1 ? "setting" : "settings"}
          {changed > 0 ? ` · ${changed} changed` : ""}
        </span>
      </summary>
      <ul className="setting-list">
        {items.map((s) => <SettingRow key={s.key} s={s} actions={actions} />)}
      </ul>
    </details>
  );
}

const VIA: Record<string, string> = { admin: "admin", cli: "server CLI", "import-env": "environment import", boot: "start-up" };

/** The change history, newest first, 50 at a time, optionally for one setting. */
function SettingsHistory({ keyFilter, onKeyFilter, settings }: { keyFilter: string; onKeyFilter: (k: string) => void; settings: SettingView[] }) {
  const filterId = useId();
  const [entries, setEntries] = useState<SettingsAuditEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<"loading" | "ok" | "error">("loading");
  const labels = useMemo(() => new Map(settings.map((s) => [s.key, plainLabel(s.label)])), [settings]);

  const current = useRef(keyFilter);
  current.current = keyFilter;
  const load = useCallback(async (from: string | null, signal?: AbortSignal) => {
    setStatus("loading");
    try {
      const page = await settingsApi.audit({ cursor: from, key: keyFilter.trim() }, signal);
      // An older page that lands after the filter changed belongs to the old list.
      if (current.current !== keyFilter) return;
      setEntries((prev) => (from ? [...prev, ...page.entries] : page.entries));
      setCursor(page.next_cursor);
      setStatus("ok");
    } catch (e) {
      if (signal?.aborted) return;
      console.error(e);
      setStatus("error");
    }
  }, [keyFilter]);

  useEffect(() => {
    const c = new AbortController();
    void load(null, c.signal);
    return () => c.abort();
  }, [load]);

  return (
    <section className="settings-history" aria-label="Change history">
      <div className="settings-tools">
        <div className="settings-search">
          <label htmlFor={filterId}>Setting key</label>
          <input
            id={filterId}
            type="search"
            value={keyFilter}
            placeholder="All settings, or a key such as MEMRAIN_RERANK"
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => onKeyFilter(e.target.value)}
          />
        </div>
      </div>
      {status === "error" && (
        <div className="warning-bar" role="alert">
          The change history could not be loaded.{" "}
          <button type="button" className="btn-link" onClick={() => void load(null)}>Try again</button>
        </div>
      )}
      {status !== "error" && entries.length === 0 && status === "ok" && (
        <div className="empty-note">
          {keyFilter.trim() ? <>No changes recorded for {keyFilter.trim()}. </> : "No setting has been changed yet. "}
          {keyFilter.trim() && <button type="button" className="btn-link" onClick={() => onKeyFilter("")}>Show every change</button>}
        </div>
      )}
      {entries.length > 0 && (
        <ol className="audit-list">
          {entries.map((e) => (
            <li key={e.id} className="audit-entry">
              <div className="audit-what">
                <span className="setting-label">{e.key ? labels.get(e.key) ?? e.key : e.action.replace(/_/g, " ")}</span>
                {e.key && labels.has(e.key) && <code className="setting-key">{e.key}</code>}
              </div>
              <div className="audit-change">{e.action === "set" || e.action === "unset" ? auditChange(e) : e.action.replace(/_/g, " ")}</div>
              <div className="audit-meta">
                <time dateTime={e.at}>{e.at.slice(0, 16).replace("T", " ")} UTC</time>
                <span>{e.actor} · {VIA[e.via] ?? e.via}</span>
              </div>
            </li>
          ))}
        </ol>
      )}
      {status === "loading" && <p className="muted small" role="status">Loading…</p>}
      {cursor && status === "ok" && (
        <button type="button" className="btn btn-secondary btn-sm settings-more" onClick={() => void load(cursor)}>
          Show older changes
        </button>
      )}
    </section>
  );
}
