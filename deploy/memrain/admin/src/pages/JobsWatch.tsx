import { api } from "../api";
import { buildHash } from "../lib/route.ts";
import { describeError, useAsync } from "../hooks.ts";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";

interface Job {
  id: string;
  kind: string;
  status: string;
  retry_count: number;
  /** A fixed code for a failure (the server classifies the error; its text never reaches the page). */
  error_code: string | null;
  created_at: string;
  finished_at: string | null;
}

const statusBadge = (s: string) =>
  s === "succeeded" ? "success" : s === "failed" ? "error" : s === "running" ? "write" : "read";

/** `kind` (from `#jobs/<kind>`) narrows the counts and the list to one job kind. */
export function JobsWatchPage({ kind = null }: { kind?: string | null }) {
  const state = useAsync<{ counts: { status: string; n: number }[]; recent: Job[]; kinds?: string[] }>(
    (signal) => api.jobsWatch(signal, kind), [kind], { intervalMs: 15000 },
  );
  const counts = state.data?.counts ?? [];
  const recent = state.data?.recent ?? [];
  const kinds = [...new Set([...(state.data?.kinds ?? []), ...(kind ? [kind] : [])])].sort();
  const error = state.status === "error" ? describeError(state.error) : "";

  return (
    <>
      <h1 className="page-title">
        Jobs{" "}
        <InfoTip label="Jobs">
          Background work the server runs on its own, such as indexing new text and nightly maintenance. Failed jobs are
          listed with their error so you can see what needs attention.
        </InfoTip>
      </h1>
      <PageIntro>Work the server runs in the background, and what failed.</PageIntro>
      {error && <div className="warning-bar">{error}</div>}

      <div className="field">
        <label htmlFor="jobs-kind">Kind</label>
        <select
          id="jobs-kind"
          value={kind ?? ""}
          onChange={(e) => { window.location.hash = buildHash({ name: "jobs", param: e.target.value || null }); }}
        >
          <option value="">All kinds</option>
          {kinds.map((k) => <option key={k} value={k}>{k}</option>)}
        </select>
      </div>

      <div className="metrics">
        {counts.length === 0 ? (
          <div className="metric"><div className="metric-value">0</div><div className="metric-label">Jobs</div></div>
        ) : counts.map((c) => (
          <div className="metric" key={c.status}>
            <div className="metric-value">{c.n}</div>
            <div className="metric-label">{c.status}</div>
          </div>
        ))}
      </div>

      <h2 className="section-title">Recent jobs</h2>
      {state.data === null ? null : recent.length === 0 ? (
        <div className="feed-empty">
          {kind ? `No ${kind} jobs yet.` : "No jobs yet. They start when an app saves text or a source syncs."}{" "}
          {!kind && <a href="#connections">Connect a source</a>}
        </div>
      ) : (
        <table>
          <thead>
            <tr><th>Kind</th><th>Status</th><th>Retries</th><th>Created</th><th>Finished</th><th>Error</th></tr>
          </thead>
          <tbody>
            {recent.map((j) => (
              <tr key={j.id}>
                <td className="mono">{j.kind}</td>
                <td><span className={`badge badge-${statusBadge(j.status)}`}>{j.status}</span></td>
                <td className="mono">{j.retry_count}</td>
                <td className="text-secondary">{new Date(j.created_at).toLocaleString()}</td>
                <td className="text-secondary">{j.finished_at ? new Date(j.finished_at).toLocaleString() : "—"}</td>
                <td className={j.error_code ? "mono error-text" : "mono"}>{j.error_code ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
