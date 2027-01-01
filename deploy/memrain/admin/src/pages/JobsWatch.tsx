import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { buildHash } from "../lib/route.ts";
import { useAsync } from "../hooks.ts";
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
interface Count { status: string; n: number }
interface Day { kind: string; worked: number; failed: number; reasons: Array<{ error_code: string; n: number }> }

const statusBadge = (s: string) =>
  s === "succeeded" ? "success" : s === "failed" ? "error" : s === "running" ? "write" : "read";

/** Failed, waiting or running: everything that did not end well or has not ended. */
const isOpen = (status: string) => status !== "succeeded" && status !== "cancelled";
const total = (counts: readonly Count[]) => counts.reduce((sum, c) => sum + c.n, 0);
const runs = (n: number) => `${fmtInt(n)} ${n === 1 ? "run" : "runs"}`;

/** "3 failed, 1 waiting": the counts of the runs this part is about, in words. */
function openText(counts: readonly Count[]): string {
  const open = counts.filter((c) => isOpen(c.status) && c.n > 0);
  return open.length === 0 ? "None failed, none wait" : open.map((c) => `${fmtInt(c.n)} ${jobStateName(c.status).toLowerCase()}`).join(", ");
}

/** "96 worked, 2 failed (It took too long.)"; with more than one reason each says how many runs it stopped. */
function dayText(d: Day): string {
  const why = d.reasons.map((r) => `${d.reasons.length > 1 ? `${fmtInt(r.n)}: ` : ""}${jobErrorText(r.error_code)}`).join(" ");
  return [d.worked > 0 ? `${fmtInt(d.worked)} worked` : "", d.failed > 0 ? `${fmtInt(d.failed)} failed${why ? ` (${why})` : ""}` : ""].filter(Boolean).join(", ");
}

/**
 * The runs behind the tasks, on the Tasks page. `kind` (from `#jobs/<kind>`) narrows the counts and the list to one
 * kind of work. `shown`: the page was opened for this part, so it is open and scrolled to; `ready` says that what
 * stands above it has loaded and will not move it any more.
 */
export function JobsWatchPage({ kind = null, shown = true, ready = true }: { kind?: string | null; shown?: boolean; ready?: boolean }) {
  const state = useAsync<{ counts: Count[]; recent: Job[]; kinds?: string[]; day?: Day[] }>(
    (signal) => api.jobsWatch(signal, kind), [kind], { intervalMs: 15000 },
  );
  const kinds = [...new Set([...(state.data?.kinds ?? []), ...(kind ? [kind] : [])])].sort();
  const [open, setOpen] = useState(shown);
  const [all, setAll] = useState(false);

  useEffect(() => { if (shown) setOpen(true); }, [shown, kind]);

  const part = useRef<HTMLHeadingElement>(null);
  const scrolledTo = useRef<string | null>(null);
  const settled = ready && state.status !== "loading";
  useEffect(() => {
    if (!shown) { scrolledTo.current = null; return; }
    if (scrolledTo.current === (kind ?? "") || !part.current) return;
    window.scrollTo({ top: part.current.getBoundingClientRect().top + window.scrollY - 96 });
    // Once per link: a later refresh must not pull a reader back here.
    if (settled) scrolledTo.current = kind ?? "";
  }, [shown, kind, settled]);

  return (
    <>
      {state.data?.day && state.data.day.length > 0 && (
        <section aria-label="The last 24 hours">
          <h2 className="section-title">The last 24 hours</h2>
          <div className="panel">
            <ul className="list-plain m-0">
              {state.data.day.map((d) => <li key={d.kind}><strong>{workName(d.kind)}</strong>: <span>{dayText(d)}</span></li>)}
            </ul>
          </div>
        </section>
      )}
      <h2 className="section-title" ref={part}>
        Runs that failed or wait{" "}
        <InfoTip label="Runs that failed or wait">
          One run is one piece of work, such as reading an account or answering a Telegram message. A failed run says why,
          and most are tried again on their own. A task that fails five times in a row pauses itself: resume it in the table
          above once the cause is gone.
        </InfoTip>
      </h2>
      <details className="panel disclosure" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary>{state.data && state.status !== "error" ? openText(state.data.counts) : "Show the runs"}</summary>
        <div className="field list-search mt-3">
          <label htmlFor="jobs-kind">Kind of work</label>
          <select
            id="jobs-kind"
            value={kind ?? ""}
            onChange={(e) => { window.location.hash = buildHash({ name: "jobs", param: e.target.value || null }); }}
          >
            <option value="">Everything</option>
            {kinds.map((k) => <option key={k} value={k}>{workName(k)}</option>)}
          </select>
        </div>
        <div className="segmented mb-3" role="group" aria-label="Show runs">
          <button type="button" className={all ? "" : "active"} aria-pressed={!all} onClick={() => setAll(false)}>Failed or waiting</button>
          <button type="button" className={all ? "active" : ""} aria-pressed={all} onClick={() => setAll(true)}>All latest</button>
        </div>
        <Section state={state}>
          {({ counts, recent }, old) => <Runs counts={counts} recent={recent} all={all} kind={kind} old={old} />}
        </Section>
      </details>
    </>
  );
}

/** The list, and under it what the counts know that the list does not show: the server sends its latest runs only. */
function Runs({ counts, recent, all, kind, old }: { counts: readonly Count[]; recent: readonly Job[]; all: boolean; kind: string | null; old: boolean }) {
  const rows = all ? recent : recent.filter((j) => isOpen(j.status));
  const known = total(counts);
  const wanted = total(all ? counts : counts.filter((c) => isOpen(c.status)));
  const older = Math.max(0, wanted - rows.length);
  if (known === 0) {
    return (
      <div className="feed-empty">
        {kind ? "Nothing of this kind has run yet." : <>Nothing has run yet. Work starts when an app saves something or an account is read. <a href="#connections">Connect an account</a></>}
      </div>
    );
  }
  if (wanted === 0) {
    // Read before a failure: whether anything failed since is not known.
    return <div className="feed-empty">{old ? "Nothing had failed and nothing was waiting then." : "Nothing failed and nothing waits."} {runs(known)} ended well or {known === 1 ? "was" : "were"} cancelled.</div>;
  }
  return (
    <>
      {rows.length > 0 && (
        <div className="table-wrap">
          <table className="stack-table">
            <thead>
              <tr><th>Work</th><th>Result</th><th>Started</th><th>Finished</th><th>Tried again</th></tr>
            </thead>
            <tbody>
              {rows.map((j) => (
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
      {older > 0 && (
        <p className="muted small">
          {fmtInt(older)} older {older === 1 ? "run" : "runs"} {all ? "" : `that failed or ${older === 1 ? "waits" : "wait"} `}{older === 1 ? "is" : "are"} not shown: this list covers the latest runs only.
          {kind === null && " Choose a kind of work above to see further back."}
        </p>
      )}
    </>
  );
}
