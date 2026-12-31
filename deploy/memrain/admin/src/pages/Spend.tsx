import { useState } from "react";
import { api } from "../api.ts";
import { useAsync } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { fmtInt, fmtKnownUsd, fmtUsd } from "../lib/format.ts";
import { outcomeName, spenderName, workName } from "../lib/work-names.ts";
import { unknownCost } from "../admin-types.ts";
import type { AgentSpendRow, SpendReport } from "../admin-types.ts";
import { CapTable, SpendTable } from "./Status.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { BatchLaneCard } from "./SpendBatchLane.tsx";
import { InlineSettingsPanel, LevelField, useInlineSettings } from "../components/InlineSetting.tsx";
import { LIMIT_KEY, advancedHref, dailyLimit } from "../lib/features.ts";
import { modelName } from "../lib/model-name.ts";

const WINDOWS = [1, 7, 30] as const;

export function SpendPage() {
  const [days, setDays] = useState<(typeof WINDOWS)[number]>(7);
  const report = useAsync<SpendReport>(() => api.spendReport(days), [days], { intervalMs: 60_000 });
  const caps = useAsync<{ agents: AgentSpendRow[] }>(() => api.agentsSpend(), [], { intervalMs: 60_000 });
  const win = days === 1 ? "last 24 hours" : `last ${days} days`;
  const used = report.data && (report.data.calls > 0 || report.data.outcomes.length > 0) ? report.data : null;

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
          <PageIntro>What Memrain may spend on AI, what it spent, and on what.</PageIntro>
        </div>
        <div className="segmented" role="group" aria-label="Window">
          {WINDOWS.map((d) => (
            <button key={d} className={d === days ? "active" : ""} aria-pressed={d === days} onClick={() => setDays(d)}>
              {d === 1 ? "24 hours" : `${d} days`}
            </button>
          ))}
        </div>
      </div>

      <SpendLimits />

      <h2 className="section-title">Total</h2>
      <Section state={report}>
        {(r) => (
          <>
            <div className="metrics">
              <div className="metric"><div className="metric-value">{fmtKnownUsd(r.total_usd, r.calls, unknownCost(r))}</div><div className="metric-label">Total, {win}</div></div>
              <div className="metric"><div className="metric-value">{fmtInt(r.calls)}</div><div className="metric-label">AI calls</div></div>
              <div className="metric">
                <div className="metric-value">{fmtUsd(r.today.spent_usd)}</div>
                <div className="metric-label">Spent today{ofLimit(r.today.brain_cap_usd)}</div>
              </div>
              {r.today.set_aside_usd > 0 && (
                <div className="metric">
                  <div className="metric-value">{fmtUsd(r.today.set_aside_usd)}</div>
                  <div className="metric-label">
                    Set aside today, cost not known yet{" "}
                    <InfoTip label="Set aside today">
                      The most that calls still running can cost, and calls that broke off before the provider said what
                      they cost. It counts towards the daily limit until midnight UTC, because the provider may charge for it.
                    </InfoTip>
                  </div>
                </div>
              )}
              <div className="metric">
                <div className="metric-value">{fmtUsd(r.today.cycle_usd)}</div>
                <div className="metric-label">Regular upkeep today{ofLimit(r.today.cycle_cap_usd)}</div>
              </div>
            </div>

            {(r.coverage.unpriced_calls > 0 || r.coverage.no_usage_calls > 0 || r.coverage.tokens_unrecorded_calls > 0) && (
              <div className="warning-bar">
                <span>The totals are not complete.</span>
                <ul className="blocker-list">
                  {r.coverage.unpriced_calls > 0 && (
                    <li>{fmtInt(r.coverage.unpriced_calls)} calls went to a model with no price and are left out{r.coverage.unpriced_models.length > 0 && <>: {r.coverage.unpriced_models.map((m, i) => <span key={m} title={m}>{i > 0 && ", "}{modelName(m)}</span>)}</>}. <a href={advancedHref("MEMRAIN_PRICING_OVERRIDES")}>Enter its price</a></li>
                  )}
                  {r.coverage.no_usage_calls > 0 && <li>{fmtInt(r.coverage.no_usage_calls)} {r.coverage.no_usage_calls === 1 ? "call has" : "calls have"} no confirmed cost, or only part of it. The most they can cost counts against the daily limit only on the UTC day they were sent.</li>}
                  {r.coverage.tokens_unrecorded_calls > 0 && <li>{fmtInt(r.coverage.tokens_unrecorded_calls)} older calls have a cost but no size recorded.</li>}
                </ul>
              </div>
            )}

            {r.calls === 0 && r.outcomes.length === 0 && (
              <div className="empty-note">No AI calls in the {win}. Costs show here once Ask or a paid feature is used.</div>
            )}
          </>
        )}
      </Section>

      <h2 className="section-title">By app</h2>
      {used && (
        <section className="panel">
          <h3 className="panel-title">Who used it, {win}</h3>
          <SpendTable rows={used.by_client} label="App" name={spenderName} none="Background work" />
        </section>
      )}
      <section className="panel mt-4">
        <h3 className="panel-title">Each app against its daily limit, today</h3>
        <Section state={caps} isEmpty={(d) => d.agents.length === 0} emptyText={<>No app with its own sign-in is connected yet. Connect one under <a href="#agents">Apps</a>.</>}>
          {(d) => <CapTable rows={d.agents} />}
        </Section>
      </section>

      {used && (
        <>
          <h2 className="section-title">What it went on, {win}</h2>
          <div className="split split-even">
            <section className="panel"><h3 className="panel-title">By model</h3><SpendTable rows={used.by_model} label="Model" name={modelName} /></section>
            <section className="panel"><h3 className="panel-title">What it was for</h3><SpendTable rows={used.by_operation} label="Work" name={workName} /></section>
            <section className="panel"><h3 className="panel-title">Did the calls work</h3><SpendTable rows={used.outcomes} label="Result" name={outcomeName} /></section>
          </div>
        </>
      )}

      <BatchLaneCard />
    </>
  );
}

const ofLimit = (cap: number | null): string =>
  cap === null ? ", no limit" : `, of ${fmtUsd(cap)}${cap === 0 ? ": paid calls are off" : ""}`;

const ASK_DAY = "MEMRAIN_CHAT_USER_DAY_USD";

/** The most Memrain may spend in a day, and the part of it Ask may use, as sentences. */
function SpendLimits() {
  const settings = useInlineSettings();
  return (
    <InlineSettingsPanel
      id="spend-limits"
      title="Limits"
      help={<>
        Once the daily limit is reached, everything paid stops until the next day; a day starts at midnight UTC.
        The limit on Ask is a part of it.
        Apps with their own sign-in have a separate limit, set on the app under <a className="info-link" href="#agents">Apps</a>.
        {" "}<a className="info-link" href={advancedHref(LIMIT_KEY)}>The daily limit in All settings</a>
        {" · "}<a className="info-link" href={advancedHref("MEMRAIN_CHAT_")}>All settings for Ask</a>
      </>}
      settings={settings}
      keys={[LIMIT_KEY, ASK_DAY]}
      empty="This server has no limits to set."
    >
      {() => (
        <>
          {settings.row(LIMIT_KEY) && dailyLimit(settings.report.data?.settings ?? []) === null && (
            <p>No daily limit is set. Ask and most paid background tasks stay off, but reading new pages can still cost money, without a limit.</p>
          )}
          <div className="alert-levels">
            <LevelField level={{ key: LIMIT_KEY, before: "Memrain may spend up to", after: "USD a day in total", money: true }} settings={settings} />
            <LevelField level={{ key: ASK_DAY, before: "Ask may spend up to", after: "USD a day", money: true }} settings={settings} />
          </div>
        </>
      )}
    </InlineSettingsPanel>
  );
}
