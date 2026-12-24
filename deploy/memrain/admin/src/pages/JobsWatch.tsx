import { api } from "../api";
import { buildHash } from "../lib/route.ts";
import { useAsync } from "../hooks.ts";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { Section } from "../components/Tile.tsx";
import { fmtInt, fmtTime } from "../lib/format.ts";
import { jobErrorText, jobStateName, workName } from "../lib/work-names.ts";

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
  const kinds = [...new Set([...(state.data?.kinds ?? []), ...(kind ? [kind] : [])])].sort();

  return (
    <>
      <h1 className="page-title">
        Jobs{" "}
        <InfoTip label="Jobs">
          Each job is one piece of background work, such as syncing an account or answering a Telegram message. A failed
          job says why. Most are tried again on their own.
        </InfoTip>
      </h1>
      <PageIntro>Work the server runs in the background, and what failed.</PageIntro>
      <div className="field list-search">
        <label htmlFor="jobs-kind">Show</label>
        <select
          id="jobs-kind"
          value={kind ?? ""}
          onChange={(e) => { window.location.hash = buildHash({ name: "jobs", param: e.target.value || null }); }}
        >
          <option value="">All jobs</option>
          {kinds.map((k) => <option key={k} value={k}>{workName(k)}</option>)}
        </select>
      </div>

      <Section state={state}>
        {({ counts, recent }) => (
          <>
            {counts.length > 0 && (
              <div className="metrics">
                {counts.map((c) => (
                  <div className="metric" key={c.status}>
                    <div className="metric-value">{fmtInt(c.n)}</div>
                    <div className="metric-label">{jobStateName(c.status)}</div>
                  </div>
                ))}
              </div>
            )}
            <h2 className="section-title">Latest jobs</h2>
            {recent.length === 0 ? (
              <div className="feed-empty">
                {kind ? "No jobs of this kind yet." : "No jobs yet. They start when an app saves text or a source syncs."}{" "}
                {!kind && <a href="#connections">Connect a source</a>}
              </div>
            ) : (
              <div className="table-wrap">
                <table className="stack-table">
                  <thead>
                    <tr><th>Job</th><th>Result</th><th>Started</th><th>Finished</th><th>Tried again</th></tr>
                  </thead>
                  <tbody>
                    {recent.map((j) => (
                      <tr key={j.id}>
                        <th scope="row" title={j.kind}>{workName(j.kind)}</th>
                        <td data-label="Result">
                          <span className={`badge badge-${statusBadge(j.status)}`}>{jobStateName(j.status)}</span>
                          {j.error_code && <div className="muted small" title={j.error_code}>{jobErrorText(j.error_code)}</div>}
                        </td>
                        <td data-label="Started" className="text-secondary">{fmtTime(j.created_at)}</td>
                        <td data-label="Finished" className="text-secondary">{j.finished_at ? fmtTime(j.finished_at) : "—"}</td>
                        <td data-label="Tried again" className="text-secondary">{j.retry_count === 0 ? "no" : j.retry_count === 1 ? "once" : `${j.retry_count} times`}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </Section>
    </>
  );
}
