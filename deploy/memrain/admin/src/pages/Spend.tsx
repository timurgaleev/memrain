import { useState } from "react";
import { api } from "../api.ts";
import { useAsync } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { fmtInt, fmtUsd } from "../lib/format.ts";
import { outcomeName, spenderName, workName } from "../lib/work-names.ts";
import type { AgentSpendRow, SpendReport } from "../admin-types.ts";
import { CapTable, SpendTable } from "./Status.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { BatchLaneCard } from "./SpendBatchLane.tsx";

const WINDOWS = [1, 7, 30] as const;

export function SpendPage() {
  const [days, setDays] = useState<(typeof WINDOWS)[number]>(7);
  const report = useAsync<SpendReport>(() => api.spendReport(days), [days], { intervalMs: 60_000 });
  const caps = useAsync<{ agents: AgentSpendRow[] }>(() => api.agentsSpend(), [], { intervalMs: 60_000 });
  const win = days === 1 ? "last 24 hours" : `last ${days} days`;

  return (
    <>
      <div className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">
            Spend{" "}
            <InfoTip label="Spend">
              What Memrain's AI calls cost. The amounts come from the price list set on the server, so they can differ
              a little from the provider's invoice; calls to a model with no price are counted on their own. Once a
              daily limit is reached, paid features stop until the next day. A day here starts at midnight UTC.
            </InfoTip>
          </h1>
          <PageIntro>What Memrain spends on AI, on what, and for whom.</PageIntro>
        </div>
        <div className="segmented" role="group" aria-label="Window">
          {WINDOWS.map((d) => (
            <button key={d} className={d === days ? "active" : ""} aria-pressed={d === days} onClick={() => setDays(d)}>
              {d === 1 ? "24 hours" : `${d} days`}
            </button>
          ))}
        </div>
      </div>

      <Section state={report}>
        {(r) => (
          <>
            <div className="metrics">
              <div className="metric"><div className="metric-value">{fmtUsd(r.total_usd)}</div><div className="metric-label">Total, {win}</div></div>
              <div className="metric"><div className="metric-value">{fmtInt(r.calls)}</div><div className="metric-label">Paid calls</div></div>
              <div className="metric">
                <div className="metric-value">{fmtUsd(r.today.brain_usd)}</div>
                <div className="metric-label">Today{r.today.brain_cap_usd !== null ? `, of ${fmtUsd(r.today.brain_cap_usd)}` : ", no limit"}</div>
              </div>
              <div className="metric">
                <div className="metric-value">{fmtUsd(r.today.cycle_usd)}</div>
                <div className="metric-label">Regular upkeep today{r.today.cycle_cap_usd !== null ? `, of ${fmtUsd(r.today.cycle_cap_usd)}` : ", no limit"}</div>
              </div>
            </div>

            {(r.coverage.unpriced_calls > 0 || r.coverage.no_usage_calls > 0 || r.coverage.tokens_unrecorded_calls > 0) && (
              <div className="warning-bar">
                <span>The totals are not complete.</span>
                <ul className="blocker-list">
                  {r.coverage.unpriced_calls > 0 && (
                    <li>{fmtInt(r.coverage.unpriced_calls)} calls went to a model with no price and are left out{r.coverage.unpriced_models.length > 0 && <>: {r.coverage.unpriced_models.join(", ")}</>}.</li>
                  )}
                  {r.coverage.no_usage_calls > 0 && <li>{fmtInt(r.coverage.no_usage_calls)} calls failed before the provider said what they cost.</li>}
                  {r.coverage.tokens_unrecorded_calls > 0 && <li>{fmtInt(r.coverage.tokens_unrecorded_calls)} older calls have a cost but no size recorded.</li>}
                </ul>
              </div>
            )}

            {r.calls === 0 && r.outcomes.length === 0 ? (
              <div className="empty-note">No paid calls in the {win}.</div>
            ) : (
              <div className="split split-even">
                <section className="panel"><h2 className="panel-title">By model</h2><SpendTable rows={r.by_model} label="Model" /></section>
                <section className="panel"><h2 className="panel-title">What it was for</h2><SpendTable rows={r.by_operation} label="Work" name={workName} /></section>
                <section className="panel"><h2 className="panel-title">Who used it</h2><SpendTable rows={r.by_client} label="App or person" name={spenderName} none="Background work" /></section>
                <section className="panel"><h2 className="panel-title">Did the calls work</h2><SpendTable rows={r.outcomes} label="Result" name={outcomeName} /></section>
              </div>
            )}

          </>
        )}
      </Section>

      <BatchLaneCard />

      <h2 className="section-title">Each app against its daily limit, today</h2>
      <section className="panel">
        <Section state={caps} isEmpty={(d) => d.agents.length === 0} emptyText="No app with its own sign-in is connected yet.">
          {(d) => <CapTable rows={d.agents} />}
        </Section>
      </section>
    </>
  );
}
