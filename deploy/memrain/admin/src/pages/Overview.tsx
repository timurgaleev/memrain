import { api, tool } from "../api.ts";
import { automationApi } from "../api-automation.ts";
import { describeError, useAsync, useNow } from "../hooks.ts";
import type { AsyncState } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { useEffect, useState } from "react";
import { readDismissed, SetupChecklist } from "../components/SetupChecklist.tsx";
import { featureHref } from "../lib/features.ts";
import { browserStorage } from "../lib/range.ts";
import { fmtAgo, fmtInt, fmtKnownUsd, fmtTime, fmtUsd } from "../lib/format.ts";
import { checklistProgress } from "../lib/onboarding.ts";
import { groupNumbers } from "../lib/page-types.ts";
import { parsePageList } from "../lib/tool-result.ts";
import { buildHash } from "../lib/route.ts";
import { tellSpendersApart } from "../lib/labels.ts";
import { capUse, unknownCost } from "../admin-types.ts";
import type { AgentSpendRow, HealthIndicators, NotificationSummary, OnboardingStatus, SpendReport } from "../admin-types.ts";

const POLL_MS = 60_000;
// Holds the setup start Home last reported a duration for, so it says it once per brain setup.
const SETUP_TIME_KEY = "memrain.admin.setup.time-shown";

function storageValue(key: string): string | null {
  try {
    return browserStorage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}
const SPEND_MS = 300_000;

interface Need { key: string; text: string; href: string; action: string; tone: "error" | "warning" | "info" }

// The list of held documents answers at most this many rows (http/admin-approvals.ts); a full list may hold more.
const LIST_CAP = 200;

const plural = (n: number, one: string, many: string) => `${fmtInt(n)} ${n === 1 ? one : many}`;

/** What waits for you, from the checks that answered; null while the first answers are still loading. */
function needsFrom(c: {
  approvals: { n: number; more: boolean } | null;
  summary: NotificationSummary | null;
  setupLeft: number | null;
  expiring: number | null;
  caps: AgentSpendRow[] | null;
}): Need[] {
  const out: Need[] = [];
  if (c.summary !== null && c.summary.open > 0) {
    const unread = c.summary.unread > 0 ? `, ${fmtInt(c.summary.unread)} new` : "";
    out.push({ key: "alerts", text: `${plural(c.summary.open, "open problem", "open problems")}${unread}`, href: "#notifications", action: "Open Problems", tone: "error" });
  }
  if (c.approvals !== null && c.approvals.n > 0) {
    const text = c.approvals.more ? `At least ${fmtInt(c.approvals.n)} changes wait` : plural(c.approvals.n, "change waits", "changes wait");
    out.push({ key: "approvals", text: `${text} for your approval`, href: "#approvals", action: "Review", tone: "warning" });
  }
  const appName = tellSpendersApart(c.caps ?? []);
  for (const r of c.caps ?? []) {
    const use = capUse(r);
    if (use === null || use < 0.8) continue;
    out.push({
      key: `cap:${r.client_id}`,
      text: `${appName(r)} has used ${Math.round(use * 100)}% of its daily limit`,
      href: "#spend", action: "Open Spend", tone: use >= 1 ? "error" : "warning",
    });
  }
  if (c.expiring !== null && c.expiring > 0) {
    out.push({ key: "tokens", text: `${plural(c.expiring, "app loses", "apps lose")} access within 7 days`, href: "#agents", action: "Open Apps", tone: "warning" });
  }
  if (c.setupLeft !== null && c.setupLeft > 0) {
    out.push({ key: "setup", text: `${plural(c.setupLeft, "setup step", "setup steps")} left`, href: "#setup", action: "Open the setup guide", tone: "info" });
  }
  return out;
}

// Home: problems first, then what waits, the setup steps and the month's spend.
// The server's own health, traffic and tasks are under System.
/** `setup`: the address of the former setup guide, which shows every step in full. */
export function OverviewPage({ setup }: { setup: boolean }) {
  const now = useNow(POLL_MS);
  const summary = useAsync<NotificationSummary>((signal) => api.notificationSummary(signal), [], { intervalMs: POLL_MS });
  const approvals = useAsync(async () => {
    const [rows, docs, changes] = await Promise.all([
      automationApi.rowHolds("held", { limit: 1 }).then((r) => r.total),
      automationApi.holds("open").then((r) => r.holds.length),
      automationApi.trustProposals("pending"),
    ]);
    return { n: rows + docs + changes.proposals.length, more: docs >= LIST_CAP || changes.next_cursor !== null };
  }, [], { intervalMs: POLL_MS });
  const onboarding = useAsync<OnboardingStatus>((signal) => api.onboarding(signal), [], { intervalMs: POLL_MS });
  const indicators = useAsync<HealthIndicators>(() => api.healthIndicators(), [], { intervalMs: POLL_MS });
  const caps = useAsync<{ agents: AgentSpendRow[] }>(() => api.agentsSpend(), [], { intervalMs: POLL_MS });

  const checks: AsyncState<unknown>[] = [summary, approvals, onboarding, indicators, caps];
  const loading = checks.some((c) => c.data === null && c.status === "loading");
  const failed = checks.filter((c) => c.status === "error");
  // What a failed check found before still stands above; from when it is, by the oldest of them.
  const seen = failed.flatMap((c) => (c.updatedAt === null ? [] : [c.updatedAt]));
  const progress = onboarding.data ? checklistProgress(onboarding.data) : null;
  // How long setup took, said once: shown on the visit that first sees all six steps done.
  const [seenStart] = useState(() => storageValue(SETUP_TIME_KEY));
  const timing = onboarding.data?.timing;
  const setupMinutes = progress?.complete ? timing?.setup_minutes ?? null : null;
  const setupStart = timing?.started_at ?? null;
  const sayTime = setupMinutes !== null && setupStart !== null && seenStart !== setupStart;
  useEffect(() => {
    if (!sayTime || setupStart === null) return;
    // Counted as said only once the page is in front of you, not in a background tab.
    const mark = () => {
      if (document.hidden) return;
      try {
        browserStorage()?.setItem(SETUP_TIME_KEY, setupStart);
      } catch { /* said again next visit */ }
      document.removeEventListener("visibilitychange", mark);
    };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [sayTime, setupStart]);
  const needs = needsFrom({
    approvals: approvals.data,
    summary: summary.data,
    // The checklist below lists the steps itself; once dismissed, this row keeps them in view.
    setupLeft: progress && !setup && readDismissed() ? progress.total - progress.done : null,
    expiring: indicators.data?.access_ending_7d ?? null,
    caps: caps.data?.agents ?? null,
  });

  return (
    <>
      <h1 className="page-title">Home</h1>
      <PageIntro>What needs you, what changed today, and how much Memrain holds for you.</PageIntro>

      <section className="panel needs" aria-labelledby="needs-title">
        <h2 id="needs-title" className="panel-title">Needs you</h2>
        {sayTime && (
          <p className="setup-time" role="status">
            Memrain is set up: all six steps took {setupMinutes === 1 ? "1 minute" : `${fmtInt(setupMinutes!)} minutes`}.
          </p>
        )}
        {needs.length > 0 ? (
          <ul className="needs-list">
            {needs.map((n) => (
              <li key={n.key} className={`needs-row needs-${n.tone}`}>
                <span className="needs-dot" aria-hidden="true" />
                <span className="needs-text">{n.text}</span>
                <a className="btn btn-secondary btn-sm" href={n.href}>{n.action}</a>
              </li>
            ))}
          </ul>
        ) : loading ? (
          <div className="skeleton" aria-busy="true" aria-label="Loading"><span /><span /></div>
        ) : failed.length === 0 ? (
          <p className="needs-clear">Everything is working. Last checked {fmtAgo(new Date(Math.min(...checks.map((c) => c.updatedAt ?? now))).toISOString(), now)}.</p>
        ) : null}
        {failed.length > 0 && (
          <div className="tile-error tile-error-inline" role="alert">
            <span>{failed.includes(summary) ? "We could not check for problems" : failed.length === 1 ? "One check did not load" : `${failed.length} checks did not load`}: {describeError(failed[0]!.error)}{seen.length > 0 && ` Last checked ${fmtTime(new Date(Math.min(...seen)).toISOString())}.`}</span>
            <button className="btn-link" onClick={() => failed.forEach((c) => c.reload())}>Try again</button>
          </div>
        )}
      </section>

      <SetupChecklist key={String(setup)} force={setup} />

      <div className="split">
        <ChangedToday now={now} />
        <MonthSpend now={now} />
      </div>

      <Holds />

      <ValueCard />
    </>
  );
}

/** How much there is, each number a way to the list behind it. */
function Holds() {
  const numbers = useAsync((signal) => api.numbers(signal), []);
  return (
    <section className="panel mt-4">
      <h2 className="panel-title">
        What Memrain holds for you{" "}
        <InfoTip label="these numbers">
          Each file, email, meeting or note is one page. A fact is one sentence Memrain took out of them or an app of yours saved.
        </InfoTip>
      </h2>
      <Section state={numbers}>
        {(n) => (
          <>
            <ul className="metrics holds">
              {groupNumbers(n).map((g) => <Held key={g.title} href={g.choice === "meeting" ? "#meetings" : buildHash({ name: "pages", param: g.choice })} count={g.pages} title={g.title} />)}
              <Held href="#entity" count={n.facts} title="Facts" />
            </ul>
            <p className="muted small">{plural(n.total, "page", "pages")} in all.</p>
          </>
        )}
      </Section>
    </section>
  );
}

const Held = ({ href, count, title }: { href: string; count: number; title: string }) => (
  <li>
    <a className="metric" href={href}>
      <span className="metric-value">{fmtInt(count)}</span>
      <span className="metric-label">{title}</span>
    </a>
  </li>
);

interface ValueRow { id: string; label: string; status: "measured" | "off" | "unavailable"; value?: Record<string, unknown>; cause?: string; turn_on?: string }
interface ValueCardData { window_days: number; state: "complete" | "degraded"; rows: ValueRow[] }

const VALUE_LABEL: Record<string, string> = {
  conversations: "Conversations saved",
  links: "Links between pages",
  brought_up: "Brought up without being asked",
  lookups_served: "Searches answered",
  loops_closed: "Promises and follow-ups closed",
  learned_items: "Learned on its own",
  agent_actions: "Actions your apps reported",
  model_spend: "Spent on AI",
};
/** Where a figure that is off is switched on. */
const TURN_ON: Record<string, string> = { MEMRAIN_LOOPS_EXTRACT: featureHref("promises") };
const PERIOD: Record<string, string> = { once: "once", monthly: "a month", yearly: "a year" };
const BASIS: Record<string, string> = { evidenced: "with proof" };

/** The figure of a measured row and what stands under it; a row that could not be read says so instead of showing 0. */
function valueLines(r: ValueRow): [string, ...string[]] {
  if (r.status === "off") return ["Off"];
  if (r.status !== "measured" || !r.value) return ["Could not be read"];
  const v = r.value as Record<string, any>;
  switch (r.id) {
    case "conversations":
    case "links":
    case "pages": return [`${fmtInt(v.new_in_window)} new`, `${fmtInt(v.total)} in all`];
    case "facts": return [`${fmtInt(v.new_in_window)} new`, `${fmtInt(v.active)} in all`];
    case "lookups_served": return [fmtInt(v.searches)];
    case "brought_up": return [fmtInt(v.pages), ...(v.opened === null ? [] : [`${fmtInt(v.opened)} opened afterwards`])];
    case "loops_closed": return [fmtInt(v.closed_in_window), `${fmtInt(v.open_now)} still open`];
    case "learned_items": return [fmtInt(v.kept), `${fmtInt(v.undone)} undone, ${fmtInt(v.pending)} waiting`];
    case "agent_actions": {
      const money = ((v.money ?? []) as Array<{ currency: string; spent: Record<string, number>; saved: Record<string, Record<string, number>> }>)
        .map((m) => {
          const spent = Object.entries(m.spent).map(([basis, n]) => `${fmtInt(n)} ${m.currency} spent (${BASIS[basis] ?? basis})`);
          const saved = Object.entries(m.saved).flatMap(([period, by]) => Object.entries(by).map(([basis, n]) => `${fmtInt(n)} ${m.currency} saved ${PERIOD[period] ?? period} (${BASIS[basis] ?? basis})`));
          return [...spent, ...saved];
        }).flat();
      const minutes = Object.entries((v.minutes_saved ?? {}) as Record<string, number>).filter(([, n]) => n > 0).map(([basis, n]) => `${plural(n, "minute", "minutes")} saved (${basis})`);
      return [fmtInt(v.done), ...minutes, ...money];
    }
    case "model_spend": return [fmtKnownUsd(v.usd, v.calls, v.unknown_calls), `${plural(v.calls, "call", "calls")}${v.unknown_calls > 0 ? `, ${fmtInt(v.unknown_calls)} with no known cost` : ""}`];
    default: return [""];
  }
}

function ValueCard() {
  const card = useAsync<ValueCardData>(() => api.valueCard(), [], { intervalMs: SPEND_MS });
  return (
    <section className="panel mt-4" aria-labelledby="value-title">
      <header className="panel-head">
        <h2 id="value-title" className="panel-title">What Memrain did in 30 days</h2>
      </header>
      <Section state={card}>
        {(c) => (
          <dl className="value-grid">
            {c.rows.map((r) => {
              const [figure, ...notes] = valueLines(r);
              return (
                <div key={r.id}>
                  <dt>{VALUE_LABEL[r.id] ?? r.label}</dt>
                  <dd className={r.status === "measured" ? "value-figure" : "muted"}>{figure}</dd>
                  {notes.map((n) => <dd key={n} className="muted small">{n}</dd>)}
                  {r.turn_on && TURN_ON[r.turn_on] && <dd className="small"><a href={TURN_ON[r.turn_on]}>Turn on</a></dd>}
                </div>
              );
            })}
          </dl>
        )}
      </Section>
    </section>
  );
}

function ChangedToday({ now }: { now: number }) {
  const changed = useAsync(async (signal) => {
    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    return parsePageList(await tool("page_list", { since, sort: "updated_desc", limit: 8 }, signal));
  }, [], { intervalMs: POLL_MS });
  return (
    <section className="panel">
      <header className="panel-head">
        <h2 className="panel-title">Changed in the last 24 hours</h2>
        <a href="#pages" className="panel-link">All pages</a>
      </header>
      <Section state={changed} isEmpty={(d) => d.length === 0} emptyText="No page changed in the last 24 hours. New notes from your apps and sources appear here.">
        {(rows) => (
          <ul className="link-list">
            {rows.map((r) => (
              <li key={r.slug}>
                <a href={buildHash({ name: "page", param: r.slug })}>
                  <span className="ll-primary">{r.title || r.slug}</span>
                  <span className="ll-secondary mono">{r.slug}</span>
                </a>
                <span className="muted ll-meta">{fmtAgo(r.updated_at, now)}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </section>
  );
}

function MonthSpend({ now }: { now: number }) {
  // The month so far in UTC, the ledger's own day boundary; a new month starts a new read.
  const month = new Date(now).toLocaleString("en", { month: "long", timeZone: "UTC" });
  const report = useAsync<SpendReport>(() => api.spendMonth(), [month], { intervalMs: SPEND_MS });
  return (
    <section className="panel" aria-labelledby="month-spend-title">
      <header className="panel-head">
        <h2 id="month-spend-title" className="panel-title">Spend this month</h2>
        <a href="#spend" className="panel-link">Open Spend</a>
      </header>
      <Section state={report}>
        {(r) => (
          <>
            <div className="month-figure">{fmtKnownUsd(r.total_usd, r.calls, unknownCost(r))}</div>
            <p className="month-sub">{month} so far (UTC days), {plural(r.calls, "AI call", "AI calls")}</p>
            {unknownCost(r) > 0 && <p className="month-sub">The cost of {plural(unknownCost(r), "call", "calls")} is not known, so this total is not complete.</p>}
            <p className="month-sub">
              {r.today.brain_cap_usd !== null
                ? `Used or set aside today: ${fmtUsd(r.today.brain_usd)} of the ${fmtUsd(r.today.brain_cap_usd)} daily limit${r.today.brain_cap_usd === 0 ? ". Paid calls are off." : ""}`
                : "No daily limit is set. Most paid features stay off, but reading new pages can still cost money."}
            </p>
          </>
        )}
      </Section>
    </section>
  );
}
