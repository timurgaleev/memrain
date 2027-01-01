import { Fragment, useState, useEffect, useRef } from "react";
import { api } from "../api";
import { useAsync } from "../hooks.ts";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { InlineSettingsPanel, LockedSetting, useInlineSettings } from "../components/InlineSetting.tsx";
import { useConfirm } from "../components/Confirm.tsx";
import { callerPlace } from "../lib/callers.ts";
import { errorSentence } from "../lib/error-text.ts";
import { fmtInt, fmtTime } from "../lib/format.ts";
import { advancedHref, chosen } from "../lib/features.ts";
import { latestOnly, tellCallersApart } from "../lib/labels.ts";
import { editMode } from "../lib/settings.ts";
import { workName } from "../lib/work-names.ts";

interface Row {
  id: number;
  agent_name: string | null;
  /** The name people gave the app; null when the logged name is all there is. */
  app_name: string | null;
  operation: string;
  latency_ms: number | null;
  status: string;
  error_message: string | null;
  created_at: string;
  /** What kind of things the app sent, never the words; null when nothing was recorded. */
  params?: { kind?: string; declared_keys?: string[]; unknown_key_count?: number; approx_bytes?: number } | null;
  /** Where it came from and what the app calls itself: only while the server keeps it (Data.callers). */
  client_address?: string | null;
  client_address_kind?: string | null;
  client_app?: string | null;
}

interface App { auth_type: "oauth" | "api_key"; id: string; name: string; display_name?: string | null }

function sentWords(p: Row["params"]): string {
  if (!p) return "Not shown";
  const names = [...(p.declared_keys ?? []), ...(p.unknown_key_count ? [`${fmtInt(p.unknown_key_count)} unknown`] : [])];
  return `${names.length > 0 ? names.join(", ") : "nothing"}${p.approx_bytes ? ` (up to ${fmtInt(p.approx_bytes / 1024)} KB)` : ""}`;
}

interface Data { page: number; per_page: number; total: number; rows: Row[]; db_enabled?: boolean; retention_days?: number | null; callers?: boolean }

export function RequestLogPage() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [agent, setAgent] = useState("");
  const [open, setOpen] = useState<number | null>(null);
  const apps = useAsync<{ agents: App[] }>(() => api.agents(), []);
  // Names met in the log itself: the server's shared key, and an app that is gone from the list.
  const [met, setMet] = useState<ReadonlyMap<string, string>>(new Map());

  const requests = useRef(latestOnly());
  const callerName = tellCallersApart(data?.rows ?? [], (r) => r.agent_name ?? "", (r) => r.app_name ?? r.agent_name ?? "No name");
  // The log names an app signed in with OAuth by its id and a key by its first name.
  const known = new Map([...met, ...(apps.data?.agents ?? []).map((a): [string, string] => (a.auth_type === "oauth" ? [a.id, a.name] : [a.name, a.display_name ?? a.name]))]);
  const nameIn = tellCallersApart([...known], ([id]) => id, ([, name]) => name);
  const choices = [...known].map((k) => ({ id: k[0], label: nameIn(k) })).sort((a, b) => a.label.localeCompare(b.label));

  const load = (page: number) => {
    // A slow answer for an earlier filter or page must not replace the newer one.
    const latest = requests.current.start();
    setLoading(true);
    return api.requests(page, agent || undefined)
      .then((d: Data) => {
        if (!latest()) return;
        setData(d);
        setOpen(null);
        setError("");
        setMet((m) => new Map([...m, ...d.rows.filter((r) => r.agent_name).map((r): [string, string] => [r.agent_name!, r.app_name ?? r.agent_name!])]));
      })
      .catch((e) => { if (latest()) setError(errorSentence(e)); })
      .finally(() => { if (latest()) setLoading(false); });
  };

  useEffect(() => { load(1); }, [agent]);

  const pages = data ? Math.max(1, Math.ceil(data.total / data.per_page)) : 1;

  const keep = <>{" "}<a href={advancedHref("MEMRAIN_REQUEST_LOG_RETENTION_DAYS")}>Change</a></>;

  return (
    <>
      <h1 className="page-title">Calls by apps</h1>
      <PageIntro>
        Every time a connected app asked Memrain for something, and whether it worked.{" "}
        <InfoTip label="Calls by apps">
          Each row is one call: which app made it, what it asked for, how long the answer took and whether it worked.
          Your own clicks in this panel are not counted.
        </InfoTip>
        {data?.db_enabled === false && (
          <> Some calls are not logged on this server. <InfoTip label="Which calls are logged">Calls from an app with its own key or sign-in are always logged. Calls with the server's shared key, or from inside the server, are logged only when <a href={advancedHref("MEMRAIN_REQUEST_LOG_DB")}>this setting</a> is on.</InfoTip></>
        )}
        {data && data.retention_days !== undefined && (
          data.retention_days === null
            ? <> Calls are kept forever.{keep}</>
            : <> Calls older than {data.retention_days} days are deleted.{keep}</>
        )}
      </PageIntro>
      <div className="filter-bar filter-wrap">
        <label className="field">
          <span>App</span>
          <select aria-label="Filter by app name" value={agent} onChange={(e) => setAgent(e.target.value)}>
            <option value="">All apps</option>
            {choices.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
          </select>
        </label>
        {agent && <button className="btn-link" onClick={() => setAgent("")}>Clear</button>}
      </div>
      {error && <div className="tile-error" role="alert"><span>{error}</span><button className="btn-link" onClick={() => void load(data?.page ?? 1)}>Retry</button></div>}

      {data === null ? (
        loading ? <div className="skeleton" aria-busy="true" aria-label="Loading"><span /><span /><span /></div> : null
      ) : data.rows.length === 0 ? (
        <div className="feed-empty">{agent ? "No calls from this app." : <>No calls yet. They appear once an app connects. <a href="#agents">Connect an app</a></>}</div>
      ) : (
        <div className={loading ? "is-loading" : undefined}>
          <div className="table-wrap">
            <table className="stack-table">
              <thead>
                <tr><th>App</th><th>Asked for</th><th>Result</th><th className="num">Took</th><th>When</th><th><span className="sr-only">Details</span></th></tr>
              </thead>
              <tbody>
                {data.rows.map((r) => {
                  const who = callerName(r);
                  const about = `Details of ${workName(r.operation)} by ${who}`;
                  return (
                    <Fragment key={r.id}>
                      <tr>
                        <th scope="row" title={r.agent_name ?? undefined}>
                          {r.agent_name && agent !== r.agent_name
                            ? <button className="btn-link" aria-label={`Show only calls by ${who}`} onClick={() => setAgent(r.agent_name!)}>{who}</button>
                            : who}
                        </th>
                        <td data-label="Asked for" title={r.operation}>{workName(r.operation)}</td>
                        <td data-label="Result">
                          <span className={`badge badge-${r.status === "success" ? "success" : "error"}`}>{r.status === "success" ? "Worked" : "Failed"}</span>
                          {r.error_message && <div className="muted small">{r.error_message.replace(/^[a-z]+(_[a-z]+)+$/, (code) => code.replaceAll("_", " "))}</div>}
                        </td>
                        <td data-label="Took" className="num">{r.latency_ms == null ? "—" : r.latency_ms < 1000 ? `${fmtInt(r.latency_ms)} ms` : `${(r.latency_ms / 1000).toFixed(1)} s`}</td>
                        <td data-label="When" className="text-secondary">{fmtTime(r.created_at)}</td>
                        <td className="row-actions">
                          <button className="btn btn-secondary btn-sm" aria-label={about} aria-expanded={open === r.id} aria-controls={open === r.id ? `call-${r.id}` : undefined}
                            onClick={() => setOpen(open === r.id ? null : r.id)}>Details</button>
                        </td>
                      </tr>
                      {open === r.id && (
                        <tr className="group-edit-row">
                          <td colSpan={6} id={`call-${r.id}`}>
                            <section aria-label={about}>
                              <dl>
                                <dt className="text-xs">App, as the server knows it</dt><dd className="mono m-0 mb-2">{r.agent_name ?? "No name"}</dd>
                                <dt className="text-xs">Tool</dt><dd className="mono m-0 mb-2">{r.operation}</dd>
                                <dt className="text-xs">
                                  What it sent{" "}
                                  <InfoTip label="What it sent">Only the kinds of things and the size are kept, never the words.</InfoTip>
                                </dt>
                                <dd className="m-0">{sentWords(r.params)}</dd>
                                {data.callers && (
                                  <>
                                    <dt className="text-xs mt-2">
                                      Called from{" "}
                                      <InfoTip label="Called from">
                                        The internet address the call came from. Memrain keeps none when it cannot be certain of it.
                                      </InfoTip>
                                    </dt>
                                    <dd className="m-0">{callerPlace(r.client_address ?? null, r.client_address_kind)}</dd>
                                    {r.client_app && (
                                      <>
                                        <dt className="text-xs mt-2">The app calls itself</dt>
                                        <dd className="m-0">{r.client_app}</dd>
                                      </>
                                    )}
                                  </>
                                )}
                              </dl>
                            </section>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="pagination">
            <button disabled={loading || data.page <= 1} onClick={() => load(data.page - 1)}>← Newer</button>
            <span>Page {data.page} of {pages}, {fmtInt(data.total)} calls</span>
            <button disabled={loading || data.page >= pages} onClick={() => load(data.page + 1)}>Older →</button>
          </div>
        </div>
      )}
      <CallerSetting onSaved={() => void load(1)} />
    </>
  );
}

const CALLERS = "MEMRAIN_REQUEST_LOG_CALLERS";

function CallerSetting({ onSaved }: { onSaved: () => void }) {
  const settings = useInlineSettings();
  const [dialog, confirm] = useConfirm();
  const s = settings.row(CALLERS);
  const { saves } = settings;
  useEffect(() => { if (saves > 0) onSaved(); }, [saves]);
  return (
    <>
      {dialog}
      <InlineSettingsPanel
        id="callers"
        title="Where calls come from"
        help="Memrain can keep the internet address of each call and the name the app gives itself, so that you notice when somebody else uses a key. You find them in the details of a call and under Manage on the Apps page. They are deleted together with the calls."
        settings={settings}
        keys={[CALLERS]}
        empty="This setting could not be found on this server."
      >
        {() => s && (
          <span className="level-row">
            <label className="alert-level">
              <span>Keep addresses</span>
              <select value={chosen(s) === "1" ? "1" : "0"} disabled={settings.busy || editMode(s) === "none"} onChange={async (e) => {
                const keep = e.target.value === "1";
                if (keep || await confirm({
                  title: "Stop keeping addresses?",
                  body: "The addresses and app names kept so far are deleted and cannot be brought back. The list of calls stays.",
                  action: "Stop and delete",
                  danger: true,
                })) await settings.save(s, keep ? "1" : "0", keep ? "Saved. Addresses are kept from now on." : "Saved. The addresses are deleted.");
              }}>
                <option value="0">No</option>
                <option value="1">Yes</option>
              </select>
            </label>
            {editMode(s) === "none" && <LockedSetting s={s} />}
          </span>
        )}
      </InlineSettingsPanel>
    </>
  );
}
