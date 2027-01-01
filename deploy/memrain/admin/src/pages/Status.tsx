import React, { useEffect, useState } from "react";
import { api } from "../api.ts";
import { useAsync, useNow } from "../hooks.ts";
import type { AsyncState } from "../hooks.ts";
import { Tile } from "../components/Tile.tsx";
import { appIdEnd, fmtAgo, fmtInt, fmtKnownUsd, fmtUsd } from "../lib/format.ts";
import { tellApart, tellSpendersApart } from "../lib/labels.ts";
import { advancedHref } from "../lib/features.ts";
import { modelName } from "../lib/model-name.ts";
import { addEvent } from "../lib/live-feed.ts";
import { jobErrorText, workName } from "../lib/work-names.ts";
import { capUse, paidOff, unknownCost } from "../admin-types.ts";
import type {
  AdminTimeseries, AgentSpendRow, AgentUsageRow, FeedEvent, FullStats, HealthBody, HealthIndicators, JobsWatch, SpendReport, Stats,
} from "../admin-types.ts";
import { InfoTip } from "../components/InfoTip.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { RangePicker } from "../components/RangePicker.tsx";
import { ChartFrame } from "../components/charts/ChartFrame.tsx";
import { LineChart } from "../components/charts/LineChart.tsx";
import { BarChart } from "../components/charts/BarChart.tsx";
import { Sparkline } from "../components/charts/Sparkline.tsx";
import { HBarList } from "../components/charts/HBarList.tsx";
import { fmtPct, partialDayTotals, pctChange } from "../lib/chart.ts";
import { browserStorage, readRange, writeRange } from "../lib/range.ts";
import type { RangeDays } from "../lib/range.ts";
import type { MetricId } from "../lib/glossary.ts";

const JOBS_MS = 15_000;
const HEALTH_MS = 30_000;
const CORPUS_MS = 300_000;
const SPEND_MS = 60_000;
const TRENDS_MS = 300_000;
const PANEL_AGENT = "admin-panel";

const pct = (n: number) => `${(Math.floor(n * 1000) / 10).toFixed(1)}%`;

/** Dollars at the precision small model bills need: $0.0034, $0.42, $12.50. */
function fmtUsdFine(n: number): string {
  if (n === 0) return "$0";
  if (Math.abs(n) >= 0.01) return `$${n.toFixed(2)}`;
  return `$${Number(n.toPrecision(2))}`;
}

const RESULT: Record<string, { tone: string; label: string }> = { success: { tone: "success", label: "Done" }, running: { tone: "write", label: "Running" } };

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

function useFeed() {
  const [events, setEvents] = useState<FeedEvent[]>([]);
  const [sse, setSse] = useState<"connecting" | "connected" | "disconnected">("connecting");
  useEffect(() => {
    // EventSource reconnects on its own; the state just follows it.
    const es = new EventSource("/admin/events");
    es.onopen = () => setSse("connected");
    es.onmessage = (e) => {
      try {
        const evt = JSON.parse(e.data) as FeedEvent;
        setEvents((prev) => addEvent(prev, evt));
      } catch { /* ignore a malformed frame */ }
    };
    es.onerror = () => setSse(es.readyState === EventSource.CLOSED ? "disconnected" : "connecting");
    return () => es.close();
  }, []);
  return { events, sse };
}

const CORPUS_WORDS = { pages: "pages", facts: "facts", entities: "people & things" } as const;

/** A figure from a second read inside a tile: never a guess while it loads or after it failed. */
const figure = <T,>(s: AsyncState<T>, of: (d: T) => React.ReactNode) => (s.status === "error" ? "not known" : s.data === null ? "…" : of(s.data));

const cost = (r: SpendReport) => fmtKnownUsd(r.total_usd, r.calls, unknownCost(r));

interface Chip { label: string; href: string; tone: "error" | "warning" }

// System → Status: how the server is doing, for whoever runs it. Home shows what needs a person.
export function StatusPage() {
  const now = useNow(5000);
  const health = useAsync<HealthBody>(() => api.health(), [], { intervalMs: HEALTH_MS });
  const brain = useAsync<FullStats>(() => api.fullStats(false), [], { intervalMs: HEALTH_MS });
  const corpus = useAsync<FullStats>(() => api.fullStats(), [], { intervalMs: CORPUS_MS });
  const stats = useAsync<Stats>(() => api.stats(), [], { intervalMs: HEALTH_MS });
  const indicators = useAsync<HealthIndicators>(() => api.healthIndicators(), [], { intervalMs: HEALTH_MS });
  const agents = useAsync<{ agents: AgentUsageRow[] }>(() => api.agents(false), [], { intervalMs: HEALTH_MS });
  const spend1 = useAsync<SpendReport>(() => api.spendReport(1), [], { intervalMs: SPEND_MS });
  const spend7 = useAsync<SpendReport>(() => api.spendReport(7), [], { intervalMs: SPEND_MS });
  const caps = useAsync<{ agents: AgentSpendRow[] }>(() => api.agentsSpend(), [], { intervalMs: SPEND_MS });
  const jobs = useAsync<JobsWatch>(() => api.jobsWatch(), [], { intervalMs: JOBS_MS });
  const { events, sse } = useFeed();
  const [showMine, setShowMine] = useState(false);
  const [range, setRange] = useState<RangeDays>(() => readRange(browserStorage()));
  const trends = useAsync<AdminTimeseries>((signal) => api.timeseries(range, signal), [range], { intervalMs: TRENDS_MS });
  const pickRange = (d: RangeDays) => { setRange(d); writeRange(browserStorage(), d); };
  const last7 = (xs: number[]) => xs.slice(-7);

  const h = brain.data?.health ?? null;
  const capName = tellSpendersApart(caps.data?.agents ?? []);
  const capRows = (caps.data?.agents ?? [])
    .map((r) => ({ row: r, use: capUse(r) }))
    .filter((r): r is { row: AgentSpendRow; use: number } => r.use !== null)
    .sort((a, b) => b.use - a.use);

  const chips: Chip[] = [];
  if (h && h.failed_jobs_24h > 0) chips.push({ label: `${h.failed_jobs_24h === 1 ? "1 run of a task" : `${fmtInt(h.failed_jobs_24h)} runs of tasks`} failed in 24 hours: see why`, href: "#jobs", tone: "error" });
  if (indicators.data && indicators.data.error_rate_24h > 2) chips.push({ label: `${indicators.data.error_rate_24h}% of the calls by apps failed: see which`, href: "#log", tone: "error" });
  if (indicators.data && indicators.data.access_ending_7d > 0) {
    const n = indicators.data.access_ending_7d;
    chips.push({ label: `${fmtInt(n)} ${n === 1 ? "app loses" : "apps lose"} access within 7 days`, href: "#agents", tone: "warning" });
  }
  if (h && h.embed_coverage_pct === null) chips.push({ label: "We could not check how much of the text a search can find", href: "#features/embed-gaps", tone: "warning" });
  else if (h && h.embed_coverage_pct !== null && h.embed_coverage_pct < 0.99) chips.push({ label: `A search finds only ${pct(h.embed_coverage_pct)} of the text: catch up`, href: "#features/embed-gaps", tone: "warning" });
  const unknown7 = spend7.data ? unknownCost(spend7.data) : 0;
  if (unknown7 > 0) chips.push({ label: `${fmtInt(unknown7)} call${unknown7 === 1 ? "" : "s"} with no known cost (7 days)`, href: "#spend", tone: "warning" });
  for (const c of capRows.filter((c) => c.use > 0.8)) {
    chips.push({ label: `${capName(c.row)} at ${Math.round(c.use * 100)}% of its daily limit`, href: "#spend", tone: c.use >= 1 ? "error" : "warning" });
  }

  const lastUpdate = Math.max(...[health, brain, stats, indicators, spend1, jobs].map((s) => s.updatedAt ?? 0));
  const visibleEvents = events.filter((e) => showMine || e.agent !== PANEL_AGENT).slice(0, 15);
  const jobCount = (s: string) => jobs.data?.counts.find((c) => c.status === s)?.n ?? 0;
  const topAgents = [...(agents.data?.agents ?? [])]
    .filter((a) => a.usage.requests_today > 0)
    .sort((a, b) => b.usage.requests_today - a.usage.requests_today)
    .slice(0, 3);
  const usageName = tellApart(agents.data?.agents ?? [], (a) => a.name);
  const topModel = [...(spend7.data?.by_model ?? [])].sort((a, b) => b.usd - a.usd)[0];
  const unread = [spend7, caps].filter((s) => s.status === "error");
  // The live feed names an OAuth app by its client id and an API key by its name; only the client id needs a lookup.
  const agentName = (id: string) => { const a = agents.data?.agents.find((x) => x.auth_type === "oauth" && x.id === id); return a ? usageName(a) : id; };

  return (
    <>
      <div className="status-strip" role="status">
        <span className="strip-item">
          <span className={`dot ${health.status === "error" ? "dot-error" : health.data ? (health.data.ok ? "dot-ok" : "dot-error") : "dot-idle"}`} />
          {health.data && health.status !== "error" ? <span className="mono">{health.data.version ?? "unknown version"}</span> : health.status === "error" ? "the server does not answer" : "checking…"}
          {health.data?.maintenance === true && <span className="badge badge-write">maintenance</span>}
        </span>
        <span className="strip-item">
          <span className={`dot ${sse === "connected" ? "dot-ok" : sse === "connecting" ? "dot-warn" : "dot-error"}`} />
          live feed {sse}
        </span>
        <span className="strip-item muted">{lastUpdate > 0 ? `updated ${fmtAgo(new Date(lastUpdate).toISOString(), now)}` : "loading…"}</span>
        {chips.length > 0 && (
          <span className="strip-chips">
            {chips.map((c) => <a key={c.label} href={c.href} className={`chip chip-${c.tone}`}>{c.label}</a>)}
          </span>
        )}
      </div>

      <div className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">
            Status{" "}
            <InfoTip label="Status">
              Every number has an <span className="info-inline">i</span> that says what it counts. The boxes show the last
              24 hours. In the charts a day starts at midnight UTC.
            </InfoTip>
          </h1>
          <PageIntro>Is everything running, which apps use Memrain, and what it costs.</PageIntro>
        </div>
        <RangePicker value={range} onChange={pickRange} />
      </div>

      <div className="tiles">
        <Tile title="Health" help={<InfoTip id="tile.health" />} state={brain} intervalMs={HEALTH_MS} now={now} isEmpty={(d) => d.health === null} emptyText="This server does not report these numbers.">
          {(d) => {
            const x = d.health;
            if (!x) return null;
            return (
              <>
                <div className="tile-figure">{x.embed_coverage_pct === null ? "Not known" : pct(x.embed_coverage_pct)}<span className="tile-unit">{x.embed_coverage_pct === null ? "could not check" : "searchable"}</span></div>
                <dl className="kv">
                  <dt>Ready to search</dt><dd>{x.embedded_chunks === null || x.embeddable_chunks === null ? "not known" : `${fmtInt(x.embedded_chunks)} / ${fmtInt(x.embeddable_chunks)}`}</dd>
                  <dt>Last saved</dt><dd>{x.lag_seconds === null ? "not known" : fmtAgo(new Date(now - x.lag_seconds * 1000).toISOString(), now)}</dd>
                  <dt>Waiting to process</dt><dd>{fmtInt(x.queue_depth)}</dd>
                  <dt>Failed runs (24 h)</dt><dd className={x.failed_jobs_24h > 0 ? "error-text" : undefined}>{fmtInt(x.failed_jobs_24h)}</dd>
                </dl>
              </>
            );
          }}
        </Tile>

        <Tile title="Traffic" window="last 24h" help={<InfoTip id="tile.traffic" />} state={stats} intervalMs={HEALTH_MS} now={now}>
          {(d) => (
            <>
              <div className="tile-figure">{fmtInt(d.requests_today ?? 0)}<span className="tile-unit">calls</span></div>
              {trends.data && <><Sparkline values={last7(trends.data.requests.map((r) => r.requests))} tone={1} /><span className="tile-sub spark-caption">7-day trend</span></>}
              <dl className="kv">
                <dt>Failed calls</dt>
                <dd className={(indicators.data?.error_rate_24h ?? 0) > 2 ? "error-text" : undefined}>
                  {figure(indicators, (i) => `${i.error_rate_24h}%`)}
                </dd>
              </dl>
              <div className="tile-sub">Busiest apps today</div>
              {agents.status === "error" ? (
                <div className="tile-empty-inline">App usage did not load. <button className="btn-link" onClick={agents.reload}>Retry</button></div>
              ) : topAgents.length === 0 ? (
                <div className="tile-empty-inline">{agents.data === null ? "Loading…" : "No app has called today."}</div>
              ) : (
                <ol className="rank">
                  {topAgents.map((a) => <li key={a.id}><span className="mono">{usageName(a)}</span><span className="num">{fmtInt(a.usage.requests_today)}</span></li>)}
                </ol>
              )}
            </>
          )}
        </Tile>

        <Tile title="Spend" window="last 24h" help={<InfoTip id="tile.spend" />} state={spend1} intervalMs={SPEND_MS} now={now}>
          {(d) => (
            <>
              <div className="tile-figure">{cost(d)}<span className="tile-unit">{fmtInt(d.calls)} calls</span></div>
              {trends.data && <><Sparkline values={last7(trends.data.spend.map((r) => r.usd))} tone={2} /><span className="tile-sub spark-caption">7-day trend</span></>}
              <dl className="kv">
                <dt>Last 7 days</dt><dd>{figure(spend7, cost)}</dd>
                <dt>Top model (7 days)</dt><dd className="ellipsis" title={topModel?.key ?? undefined}>{figure(spend7, () => (topModel ? (topModel.key ? modelName(topModel.key) : "unknown") : "none"))}</dd>
                <dt>Closest to its limit today</dt>
                <dd>{figure(caps, (c) => (capRows[0] ? `${capName(capRows[0].row)} ${Math.round(capRows[0].use * 100)}%` : c.agents.some(paidOff) ? "none; paid calls are off for an app" : "no app has a limit"))}</dd>
              </dl>
              {unread.length > 0 && (
                <div className="tile-error tile-error-inline" role="alert">
                  <span>Some of these numbers did not load.</span>
                  <button className="btn-link" onClick={() => unread.forEach((s) => s.reload())}>Retry</button>
                </div>
              )}
            </>
          )}
        </Tile>

        <Tile title="Tasks" help={<InfoTip id="tile.jobs" />} state={jobs} intervalMs={JOBS_MS} now={now}>
          {(d) => {
            const lastFail = d.recent.find((j) => j.status === "failed");
            return (
              <>
                <div className="tile-figure">{fmtInt(jobCount("running"))}<span className="tile-unit">running</span></div>
                <dl className="kv">
                  <dt>Waiting</dt><dd>{fmtInt(jobCount("pending"))}</dd>
                  <dt>Failed, still on record</dt><dd className={jobCount("failed") > 0 ? "error-text" : undefined}>{fmtInt(jobCount("failed"))}</dd>
                  <dt>Last failure</dt>
                  <dd className="ellipsis">{lastFail ? <a href="#jobs">{workName(lastFail.kind)}, {fmtAgo(lastFail.finished_at ?? lastFail.created_at, now)}</a> : "none recent"}</dd>
                </dl>
                {lastFail?.error_code && <p className="muted small">{jobErrorText(lastFail.error_code)}</p>}
              </>
            );
          }}
        </Tile>
      </div>

      <section className="corpus" aria-label="What Memrain holds">
        {(["pages", "facts", "entities"] as const).map((k) => (
          <div className="corpus-cell" key={k}>
            <div className="corpus-value">
              {corpus.data?.counts ? fmtInt(corpus.data.counts[k]) : corpus.status === "error" ? "—" : <span className="skeleton-inline" />}
            </div>
            <div className="corpus-label">{CORPUS_WORDS[k]} <InfoTip id={`corpus.${k}` as MetricId} /></div>
          </div>
        ))}
        {corpus.status === "error" && (
          <button className="btn-link corpus-retry" onClick={corpus.reload}>{corpus.data === null ? "Counts failed to load. Retry" : `Counts are from ${fmtAgo(new Date(corpus.updatedAt ?? 0).toISOString(), now)}: the last read failed. Retry`}</button>
        )}
      </section>

      <TrendCharts trends={trends} now={now} />

      <section className="panel mt-4">
        <header className="panel-head">
          <h2 className="panel-title">Live activity</h2>
          <label className="toggle">
            <input type="checkbox" checked={showMine} onChange={(e) => setShowMine(e.target.checked)} />
            Show my own calls
          </label>
        </header>
        {visibleEvents.length === 0 ? (
          <div className="empty-note">
            {sse === "connected"
              ? "Nothing since you opened this page. Calls and background tasks show up here as they happen."
              : sse === "connecting" ? "Connecting to the live feed…" : "Live feed disconnected. It reconnects on its own."}
          </div>
        ) : (
          <div className="table-wrap">
            <table className="stack-table">
              <thead><tr><th>App</th><th>What it did</th><th className="num">Took</th><th>Result</th><th>When</th></tr></thead>
              <tbody>
                {visibleEvents.map((e, i) => (
                  <tr key={`${e.timestamp}:${i}`}>
                    <th scope="row" title={e.agent}>{e.kind === "job" ? "Background task" : agentName(e.agent)}</th>
                    <td data-label="What it did" title={e.operation}>{e.kind === "job" && e.operation === "other" ? "Other work" : workName(e.operation)}</td>
                    <td data-label="Took" className="num">{e.phase === "start" ? "—" : `${fmtInt(e.latency_ms)} ms`}</td>
                    <td data-label="Result"><span className={`badge badge-${RESULT[e.status]?.tone ?? "error"}`}>{RESULT[e.status]?.label ?? "Failed"}</span></td>
                    <td data-label="When" className="muted">{fmtAgo(e.timestamp, now)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* The detail behind spend and caps lives on the Spend page; the tiles and the chips above flag what needs you. */}
      <p className="muted small mt-3">
        Spend, last 7 days: {figure(spend7, cost)} · <a href="#spend">Open Spend</a> for details and limits.
      </p>
    </>
  );
}

function retentionNote(d: AdminTimeseries): React.ReactNode {
  return d.request_log.retention_days === null
    ? null
    : <> Calls older than {d.request_log.retention_days} days are deleted.</>;
}

function activityEmpty(d: AdminTimeseries): React.ReactNode {
  return d.request_log.db_enabled
    ? <>No app has called Memrain in this range. <a href="#agents">Connect an app</a>.{retentionNote(d)}</>
    : <>No calls listed in this range. Some calls are not listed on this server. <InfoTip label="Which calls are listed">Calls from an app with its own key or sign-in are always listed. Calls with the server's shared key, or from the server itself, are listed only when <a className="info-link" href={advancedHref("MEMRAIN_REQUEST_LOG_DB")}>this setting</a> is on.</InfoTip>{retentionNote(d)}</>;
}

function oauthOnly(d: AdminTimeseries): React.ReactNode {
  return d.request_log.db_enabled
    ? null
    : <>Calls with the server's shared key are not listed here. <InfoTip label="Which calls are listed">Calls from an app with its own key or sign-in are always listed. Calls with the server's shared key, or from the server itself, are listed only when <a className="info-link" href={advancedHref("MEMRAIN_REQUEST_LOG_DB")}>this setting</a> is on.</InfoTip></>;
}

function TrendCharts({ trends, now }: { trends: AsyncState<AdminTimeseries>; now: number }) {
  const noCalls = (d: AdminTimeseries) => d.request_log.rows_in_window === 0;
  const searches = (d: AdminTimeseries) => partialDayTotals(d.searches.map((r) => r.searches), d.previous.searches);
  const frame = { state: trends, now, intervalMs: TRENDS_MS };
  const period = (d: AdminTimeseries) => `previous ${d.days} days`;
  return (
    <>
      <div className="split split-even chart-row">
        <ChartFrame
          {...frame}
          title="Activity"
          help="chart.activity"
          isEmpty={noCalls}
          empty={activityEmpty}
          note={oauthOnly}
          summary={(d) => `${fmtInt(d.totals.requests)} calls · ${fmtPct(pctChange(d.totals.requests, d.previous.requests))} vs ${period(d)} (same time of day)`}
        >
          {(d) => (
            <LineChart
              title="Calls per day"
              days={d.buckets}
              yFormat={fmtInt}
              series={[
                { key: "requests", label: "Calls", values: d.requests.map((r) => r.requests), tone: 1, area: true },
                { key: "errors", label: "Failed", values: d.requests.map((r) => r.errors), tone: "error" },
              ]}
            />
          )}
        </ChartFrame>
        <ChartFrame
          {...frame}
          title="Estimated model cost"
          help="chart.spend"
          isEmpty={(d) => d.totals.usd === 0 && d.totals.priced_calls === 0 && d.totals.unpriced_calls === 0}
          empty="Nothing was spent in this range. Spending starts when an app searches or saves text with a paid model."
          summary={(d) => (
            <>
              {fmtUsdFine(d.totals.usd)} known
              {d.totals.priced_calls > 0 && <> · {fmtUsdFine(d.totals.usd / d.totals.priced_calls)} per call</>}
              {d.totals.unpriced_calls > 0 && <> · <span className="warn-text">{fmtInt(d.totals.unpriced_calls)} calls without a price</span></>}
              {" "}· {fmtPct(pctChange(d.totals.usd, d.previous.usd))} vs {period(d)}
            </>
          )}
        >
          {(d) => (
            <BarChart
              title="Estimated model cost per day"
              days={d.buckets}
              yFormat={fmtUsdFine}
              series={d.spend_models.map((m, i) => ({
                key: m.key,
                label: modelName(m.label),
                values: d.spend.map((r) => r.by_model[m.key] ?? 0),
                tone: i + 1,
              }))}
              {...(d.brain_cap_usd !== null
                ? { refLine: { value: d.brain_cap_usd, label: `Current daily limit ${fmtUsdFine(d.brain_cap_usd)}` } }
                : {})}
            />
          )}
        </ChartFrame>
      </div>

      <div className="split split-even chart-row">
        <ChartFrame
          {...frame}
          title="New content"
          help="chart.content"
          isEmpty={(d) => d.totals.pages_created + d.totals.page_edits + d.totals.facts_added === 0}
          empty="Nothing was written in this range. Pages appear when an app or an import saves a note."
          summary={(d) => `Pages now ${fmtInt(d.corpus_now.pages)} (+${fmtInt(d.totals.pages_created)} created in range) · Facts now ${fmtInt(d.corpus_now.facts)}`}
        >
          {(d) => (
            <LineChart
              title="New content per day"
              days={d.buckets}
              yFormat={fmtInt}
              series={[
                { key: "created", label: "Pages created", values: d.content.map((r) => r.pages_created), tone: 1 },
                { key: "edits", label: "Page edits", values: d.content.map((r) => r.page_edits), tone: 5 },
                { key: "facts", label: "Facts added", values: d.content.map((r) => r.facts_added), tone: 3 },
              ]}
            />
          )}
        </ChartFrame>
        <ChartFrame
          {...frame}
          title="Searches"
          help="chart.searches"
          isEmpty={(d) => searches(d).total === 0}
          empty="No searches ran in this range. Your own searches in this panel are not counted. New searches can take a minute to appear."
          summary={(d) => {
            const s = searches(d);
            return `${fmtInt(s.total)} searches · ${fmtPct(s.change)} vs previous period (completed days)`;
          }}
        >
          {(d) => (
            <LineChart
              title="Searches per day"
              days={d.buckets}
              yFormat={fmtInt}
              series={[{ key: "searches", label: "Searches", values: d.searches.map((r) => r.searches), tone: 3, area: true }]}
            />
          )}
        </ChartFrame>
      </div>

      <div className="split split-even chart-row">
        <ChartFrame {...frame} title="What apps do most" help="chart.top_tools" isEmpty={(d) => noCalls(d) || d.top_tools.length === 0} empty={activityEmpty} note={oauthOnly}>
          {(d) => (
            <HBarList
              label="What apps do most"
              format={fmtInt}
              rows={d.top_tools.map((t) => ({
                key: t.operation,
                label: workName(t.operation),
                title: t.operation,
                value: t.calls,
                href: "#log",
                ...(t.errors > 0 ? { note: `${fmtInt(t.errors)} ${t.errors === 1 ? "error" : "errors"}` } : {}),
              }))}
            />
          )}
        </ChartFrame>
        <ChartFrame {...frame} title="Which apps use Memrain" help="chart.agents" isEmpty={(d) => noCalls(d) || d.top_agents.length === 0} empty={activityEmpty} note={oauthOnly}>
          {(d) => {
            const rest = d.totals.requests - sum(d.top_agents.map((a) => a.calls));
            return (
              <>
                <HBarList
                  label="Calls per app"
                  format={fmtInt}
                  rows={d.top_agents.map((a) => {
                    const note = appIdEnd(a.id, a.agent);
                    return { key: a.id, label: a.agent, title: a.id, value: a.calls, ...(note ? { note } : {}) };
                  })}
                />
                {rest > 0 && <p className="hint hbar-more">and {fmtInt(rest)} more calls</p>}
              </>
            );
          }}
        </ChartFrame>
      </div>
    </>
  );
}

export function SpendTable({ rows, label, name = (k) => k, none = "Not recorded" }: {
  rows: SpendReport["by_model"];
  label: string;
  /** The row's plain name; the id stays in its tooltip. */
  name?: (key: string) => string;
  none?: string;
}) {
  const sorted = [...rows].sort((a, b) => b.usd - a.usd);
  const max = Math.max(...sorted.map((r) => r.usd), 0);
  return (
    <div className="table-wrap">
      <table className="spend-table">
        <thead><tr><th>{label}</th><th className="num">Calls</th><th className="num">USD</th><th className="bar-col" aria-hidden="true" /></tr></thead>
        <tbody>
          {sorted.map((r) => (
            <tr key={r.key ?? "(none)"}>
              <td className="ellipsis" title={r.key ?? undefined}>{r.key === null ? none : name(r.key)}</td>
              <td className="num mono">{fmtInt(r.calls)}</td>
              <td className="num mono">{fmtKnownUsd(r.usd, r.calls, r.unknown_calls ?? 0)}</td>
              <td className="bar-col" aria-hidden="true">
                <span className="bar"><span className="bar-fill" style={{ width: `${max > 0 ? (r.usd / max) * 100 : 0}%` }} /></span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function CapTable({ rows }: { rows: AgentSpendRow[] }) {
  const name = tellSpendersApart(rows);
  return (
    <div className="table-wrap">
      <table className="stack-table">
        <thead><tr><th>App</th><th className="num">Spent</th><th className="num">Set aside</th><th className="num">Limit</th><th className="bar-col">Used</th></tr></thead>
        <tbody>
          {rows.map((r) => {
            const use = capUse(r);
            const tone = use === null ? "" : use >= 1 ? " bar-error" : use > 0.8 ? " bar-warn" : "";
            return (
              <tr key={r.client_id}>
                <th scope="row" title={r.client_id}>{name(r)}</th>
                <td data-label="Spent" className="num mono">{fmtUsd(Number(r.spent_cents_today) / 100)}</td>
                <td data-label="Set aside" className="num mono">{fmtUsd(Number(r.pending_cents) / 100)}</td>
                <td data-label="Limit" className="num mono">{r.cap_usd_per_day === null ? "none" : fmtUsd(Number(r.cap_usd_per_day))}</td>
                <td data-label="Used" className="bar-col">
                  {use === null ? <span className="muted">{paidOff(r) ? "Paid calls off" : "no limit"}</span> : (
                    <span className="bar-with-label">
                      <span className={`bar${tone}`}><span className="bar-fill" style={{ width: `${Math.min(100, use * 100)}%` }} /></span>
                      <span className="mono">{Math.round(use * 100)}%</span>
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
