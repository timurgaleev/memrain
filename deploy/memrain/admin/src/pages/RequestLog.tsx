import { useState, useEffect, useRef } from "react";
import { api } from "../api";
import { useDebounced } from "../hooks.ts";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { errorSentence } from "../lib/error-text.ts";
import { fmtInt, fmtTime } from "../lib/format.ts";
import { advancedHref } from "../lib/features.ts";
import { latestOnly, tellCallersApart } from "../lib/labels.ts";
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
}

interface Data { page: number; per_page: number; total: number; rows: Row[]; db_enabled?: boolean; retention_days?: number | null }

export function RequestLogPage() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [agent, setAgent] = useState("");
  const agentFilter = useDebounced(agent.trim(), 300);

  const requests = useRef(latestOnly());
  const callerName = tellCallersApart(data?.rows ?? [], (r) => r.agent_name ?? "", (r) => r.app_name ?? r.agent_name ?? "No name");

  const load = (page: number) => {
    // A slow answer for an earlier filter or page must not replace the newer one.
    const latest = requests.current.start();
    setLoading(true);
    return api.requests(page, agentFilter || undefined)
      .then((d: Data) => { if (latest()) { setData(d); setError(""); } })
      .catch((e) => { if (latest()) setError(errorSentence(e)); })
      .finally(() => { if (latest()) setLoading(false); });
  };

  useEffect(() => { load(1); }, [agentFilter]);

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
          <input
            value={agent}
            onChange={(e) => setAgent(e.target.value)}
            placeholder="all apps"
            list="known-agents"
            aria-label="Filter by app name"
          />
          <datalist id="known-agents"><option value="admin-panel" /></datalist>
        </label>
        {agent && <button className="btn-link" onClick={() => setAgent("")}>Clear</button>}
      </div>
      {error && <div className="tile-error" role="alert"><span>{error}</span><button className="btn-link" onClick={() => void load(data?.page ?? 1)}>Retry</button></div>}

      {data === null ? (
        loading ? <div className="skeleton" aria-busy="true" aria-label="Loading"><span /><span /><span /></div> : null
      ) : data.rows.length === 0 ? (
        <div className="feed-empty">{agentFilter ? `No calls from “${agentFilter}”.` : <>No calls yet. They appear once an app connects. <a href="#agents">Connect an app</a></>}</div>
      ) : (
        <div className={loading ? "is-loading" : undefined}>
          <div className="table-wrap">
            <table className="stack-table">
              <thead>
                <tr><th>App</th><th>Asked for</th><th>Result</th><th className="num">Took</th><th>When</th></tr>
              </thead>
              <tbody>
                {data.rows.map((r) => (
                  <tr key={r.id}>
                    <th scope="row" title={r.agent_name ?? undefined}>{callerName(r)}</th>
                    <td data-label="Asked for" title={r.operation}>{workName(r.operation)}</td>
                    <td data-label="Result">
                      <span className={`badge badge-${r.status === "success" ? "success" : "error"}`}>{r.status === "success" ? "Worked" : "Failed"}</span>
                      {r.error_message && <div className="muted small">{r.error_message.replace(/^[a-z]+(_[a-z]+)+$/, (code) => code.replaceAll("_", " "))}</div>}
                    </td>
                    <td data-label="Took" className="num">{r.latency_ms == null ? "—" : r.latency_ms < 1000 ? `${fmtInt(r.latency_ms)} ms` : `${(r.latency_ms / 1000).toFixed(1)} s`}</td>
                    <td data-label="When" className="text-secondary">{fmtTime(r.created_at)}</td>
                  </tr>
                ))}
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
    </>
  );
}
