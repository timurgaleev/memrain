import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useAsync, useDebounced, usePagedList, type AsyncState } from "../hooks.ts";
import { errorSentence } from "../lib/error-text.ts";
import { fmtDate, fmtInt, fmtTime, fmtUsd } from "../lib/format.ts";
import {
  ANSWERS, holderName, PREDICTION_PARTS, predictionPart, recordText, RESULT, spaceName,
  type FoundDates, type JudgePlan, type Prediction, type PredictionCalls, type PredictionQuality, type PredictionState, type PredictionSummary, type RecordRow,
} from "../lib/predictions.ts";
import { buildHash } from "../lib/route.ts";
import { InfoTip } from "./InfoTip.tsx";
import { LoadMore } from "./LoadMore.tsx";
import { PageIntro } from "./PageIntro.tsx";
import { SourceLink } from "./SourceLink.tsx";
import { Section } from "./Tile.tsx";

const SEARCH_FROM = 15;
const many = (n: number, word: string) => `${fmtInt(n)} ${word}${n === 1 ? "" : "s"}`;

/**
 * #predictions[/<part>]: a person's predictions and how they turned out. Shared by the everyday panel and Admin;
 * each passes its own calls.
 */
export function PredictionsPage({ param, calls }: { param: string | null; calls: PredictionCalls }) {
  const here = predictionPart(param);
  // Read again after a change to many at once.
  const [stamp, setStamp] = useState(0);
  const summary = useAsync<PredictionSummary>((signal) => calls.summary(signal), [stamp, here.id]);
  const counts = summary.data?.counts;
  return (
    <>
      <nav className="subnav" aria-label="Predictions">
        {PREDICTION_PARTS.filter((p) => p.id !== "undated").map((p) => (
          <a key={p.id} href={`#predictions/${p.param}`} className={`subnav-item${p === here ? " active" : ""}`} aria-current={p === here ? "page" : undefined}>{p.title}</a>
        ))}
      </nav>
      <h1 className="page-title">
        {here.id === "undated" ? "Predictions without a date" : "Predictions"}{" "}
        <InfoTip label="Predictions">
          What people said would happen, found in your documents or written down by you and your apps. Say how each one
          turned out, and Results shows who and what was right most often. Your answers also teach Memrain how far to trust a guess.
        </InfoTip>
      </h1>
      <PageIntro>{here.intro}</PageIntro>
      {here.id === "resolved" && <Results summary={summary} calls={calls} onStarted={() => setStamp((n) => n + 1)} />}
      {here.id === "undated" && counts !== undefined && counts.undated > 0 && <FindDates calls={calls} onSaved={() => setStamp((n) => n + 1)} />}
      <Predictions key={`${here.id}:${stamp}`} state={here.id} empty={here.empty} calls={calls} onAnswered={() => void summary.reload()} />
      {here.id === "answer" && counts !== undefined && counts.undated > 0 && (
        <p className="muted small mt-3">{many(counts.undated, "prediction")} {counts.undated === 1 ? "names" : "name"} no date, so there is nothing to answer yet. <a href="#predictions/undated">Show them</a></p>
      )}
      {here.id === "answer" && summary.data?.outdated && (
        <p className="muted small mt-3">Some opinions may no longer hold. <a href={buildHash({ name: "page", param: summary.data.outdated.slug })}>Report of {fmtDate(summary.data.outdated.at)}</a></p>
      )}
    </>
  );
}

function Predictions({ state, empty, calls, onAnswered }: { state: PredictionState; empty: string; calls: PredictionCalls; onAnswered: () => void }) {
  const field = useId();
  const [search, setSearch] = useState("");
  const q = useDebounced(search.trim(), 300);
  const list = usePagedList<Prediction>(async (cursor, _limit, signal) => {
    const page = await calls.list({ state, q, cursor }, signal ?? undefined);
    return { items: page.items, next: page.next_cursor };
  }, [q]);
  // Once there was something to search the field stays, also while a search reloads the list.
  const long = useRef(false);
  if (list.hasMore || (list.data?.items.length ?? 0) > SEARCH_FROM) long.current = true;
  return (
    <section className="panel" aria-label="Predictions">
      {long.current && (
        <div className="filter-bar filter-wrap">
          <div className="field promise-search">
            <label htmlFor={field}>Find by words</label>
            <input id={field} type="search" value={search} autoComplete="off" spellCheck={false} maxLength={200} onChange={(e) => setSearch(e.target.value)} />
          </div>
        </div>
      )}
      <Section state={list} isEmpty={(d) => d.items.length === 0 && !list.hasMore} emptyText={q !== ""
        ? <>Nothing matches. <button type="button" className="btn-link" onClick={() => setSearch("")}>Show all</button></>
        : empty}>
        {(d) => (
          <>
            <ul className="line-list">{d.items.map((p) => <Row key={p.id} p={p} calls={calls} onAnswered={onAnswered} />)}</ul>
            <LoadMore list={list} />
          </>
        )}
      </Section>
    </section>
  );
}

function Row({ p, calls, onAnswered }: { p: Prediction; calls: PredictionCalls; onAnswered: () => void }) {
  const day = (d: string) => (/^\d{4}-\d{2}-\d{2}$/.test(d) ? fmtDate(d, new Date(), "UTC") : d);
  const today = new Date().toISOString().slice(0, 10);
  const facts: ReactNode[] = [
    `${p.holder === null ? "" : `${holderName(p.holder)}, `}${Math.round(p.weight * 100)}% sure`,
    ...(p.since === null ? [] : [`said ${day(p.since)}`]),
    ...(p.until === null ? [] : [p.until < today ? `was due ${day(p.until)}` : `due ${day(p.until)}`]),
    ...(p.title === null ? [] : [p.title]),
    ...(p.source_url === null ? [] : [<SourceLink key="s" url={p.source_url} title={p.claim} />]),
  ];
  return (
    <li>
      <div className="wrap-anywhere">
        <div>{p.page === null ? p.claim : <a href={buildHash({ name: "page", param: p.page })}>{p.claim}</a>}</div>
        <div className="muted small">{facts.map((f, i) => <span key={i}>{i > 0 && " · "}{f}</span>)}</div>
        {p.check !== null && <div className="small">Memrain checked: {RESULT[p.check.verdict].toLowerCase()}. Is that right?</div>}
      </div>
      <Answers p={p} calls={calls} onAnswered={onAnswered} />
    </li>
  );
}

/** The four answers, and in their place the one given, with a way to change it. */
function Answers({ p, calls, onAnswered }: { p: Prediction; calls: PredictionCalls; onAnswered: () => void }) {
  const [given, setGiven] = useState<{ quality: PredictionQuality; text: string } | null>(p.quality === null ? null
    : { quality: p.quality, text: `${RESULT[p.quality]}${p.by === "memrain" ? ", says Memrain" : ""}${p.resolved_at === null ? "" : `, ${fmtDate(p.resolved_at)}`}.` });
  const [asking, setAsking] = useState(p.quality === null);
  const [revision, setRevision] = useState(p.revision);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The button just pressed is gone: the keyboard goes on with the first one in its place, unless its person went on elsewhere meanwhile.
  const box = useRef<HTMLDivElement>(null);
  const moved = useRef(false);
  useEffect(() => {
    if (!moved.current || busy) return;
    moved.current = false;
    box.current?.querySelector("button")?.focus();
  }, [asking, busy]);
  const ask = (open: boolean) => { moved.current = true; setAsking(open); };
  const answer = async (quality: PredictionQuality) => {
    setBusy(true);
    setError("");
    try {
      const r = await calls.resolve(p.id, revision, quality);
      moved.current = document.activeElement === document.body || box.current?.contains(document.activeElement) === true;
      setGiven({ quality, text: r.state === "waiting" ? "Sent to the owner, who wrote this page and decides." : `${RESULT[quality]}.` });
      setAsking(false);
      if (r.revision !== undefined) setRevision(r.revision);
      // The counts and the record are read again, so they show this answer too.
      if (r.state === "resolved") onAnswered();
    } catch (e) {
      setError(errorSentence(e));
    } finally {
      setBusy(false);
    }
  };
  const button = (label: string, onClick: () => void) => (
    <button key={label} type="button" className="btn btn-secondary btn-sm" disabled={busy} aria-label={`${label}: ${p.claim}`} onClick={onClick}>{label}</button>
  );
  return (
    <div className="promise-actions" ref={box} role="group" aria-label={`Answers: ${p.claim}`} aria-busy={busy}>
      <span className="muted small" role="status">{asking ? "" : given?.text}</span>
      {asking ? <>{ANSWERS.map(([quality, label]) => button(label, () => void answer(quality)))}{given !== null && button("Cancel", () => ask(false))}</>
        : button("Change", () => ask(true))}
      {error && <p className="error-text" role="alert">{error}</p>}
    </div>
  );
}

function Results({ summary, calls, onStarted }: { summary: AsyncState<PredictionSummary>; calls: PredictionCalls; onStarted: () => void }) {
  return (
    <Section state={summary}>
      {({ record, statements, statements_at, statements_source, paid, judge_again }) => (
        <>
          {record.all.known > 0 && (
            <>
              <div className="metrics">
                <div className="metric"><div className="metric-value">{record.all.few || record.all.accuracy === null ? "Too few" : `${Math.round(record.all.accuracy * 100)}%`}</div><div className="metric-label">Right</div></div>
                <div className="metric"><div className="metric-value">{fmtInt(record.all.right)}</div><div className="metric-label">Came true</div></div>
                <div className="metric"><div className="metric-value">{fmtInt(record.all.wrong)}</div><div className="metric-label">Did not</div></div>
                <div className="metric"><div className="metric-value">{fmtInt(record.all.partly)}</div><div className="metric-label">Partly</div></div>
              </div>
              <p className="muted small mb-3">{many(record.all.by_person, "result")} from people, {fmtInt(record.all.known - record.all.by_person)} from Memrain's own check.</p>
              <div className="panel">
                <RecordList title="By topic" rows={record.domains} name={(n) => n} />
                <RecordList title="By who said it" rows={record.holders} name={holderName} />
                <RecordList title="By source" rows={record.sources} name={spaceName} />
              </div>
            </>
          )}
          {statements.length > 0 && (
            <section className="panel" aria-label="What stands out">
              <h2 className="section-title">What stands out{statements_source !== null && ` in ${spaceName(statements_source)}`}</h2>
              <ul className="list-plain text-secondary text-sm">{statements.map((s, i) => <li key={i} className="mb-2">{s}</li>)}</ul>
              {statements_at !== null && <p className="muted small">Counted {fmtTime(statements_at)}</p>}
            </section>
          )}
          {paid && <CheckAgain last={judge_again} calls={calls} onStarted={onStarted} />}
        </>
      )}
    </Section>
  );
}

function RecordList({ title, rows, name }: { title: string; rows: RecordRow[]; name: (n: string) => string }) {
  if (rows.length === 0) return null;
  return (
    <>
      <h2 className="section-title">{title}</h2>
      <div className="health-panel measure-sm mb-2">
        {rows.map((r) => <div key={r.name} className="health-row"><span className="wrap-anywhere">{name(r.name)}</span><span className={r.few ? "muted" : undefined}>{recordText(r)}</span></div>)}
      </div>
    </>
  );
}

/** A paid step of one panel: what it would do first, then a yes, then what came of it. */
function useStep() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const run = async (work: () => Promise<string | null>) => {
    setBusy(true);
    setMessage(null);
    try {
      const text = await work();
      if (text !== null) setMessage({ ok: true, text });
    } catch (e) {
      setMessage({ ok: false, text: errorSentence(e) });
    } finally {
      setBusy(false);
    }
  };
  return { busy, run, said: message && <p className={message.ok ? "small" : "error-text"} role={message.ok ? "status" : "alert"}>{message.text}</p> };
}

function CheckAgain({ last, calls, onStarted }: { last: PredictionSummary["judge_again"]; calls: PredictionCalls; onStarted: () => void }) {
  const { busy, run, said } = useStep();
  const [plan, setPlan] = useState<JudgePlan | null>(null);
  const running = last !== null && last.finished_at === null;
  const ask = () => run(async () => {
    const p = await calls.judgePlan();
    if (p.takes === 0) return "Nothing needs another check.";
    if (p.max_usd === null) return "The chosen AI model has no known price, so this cannot run.";
    setPlan(p);
    return null;
  });
  const start = (max: number) => run(async () => {
    setPlan(null);
    await calls.judgeAgain(max);
    onStarted();
    return "Started. Reload this page in a few minutes to see the results.";
  });
  return (
    <section className="panel" aria-label="Memrain's own check">
      <h2 className="section-title">
        Memrain's own check{" "}
        <InfoTip label="Memrain's own check">
          An AI model compares a prediction with what your documents say happened later. New ones are checked overnight.
          This checks again the ones an earlier version looked at, and those it could not decide more than a month ago. Your own answers stay.
        </InfoTip>
      </h2>
      {last !== null && (
        <p className="small">{running ? `Running since ${fmtTime(last.started_at)}: ${many(last.looked_at, "prediction")} looked at so far.`
          : `Last time, ${fmtTime(last.finished_at!)}: ${many(last.looked_at, "prediction")} looked at, ${fmtInt(last.judged)} with a new result.${last.errors > 0 ? ` ${fmtInt(last.errors)} could not be read.` : ""}${last.stopped ? " It stopped at a spending limit, so some are left." : ""}`}</p>
      )}
      {plan !== null && plan.max_usd !== null ? (
        <div className="row">
          <span className="small">This checks {many(plan.takes, "prediction")} and costs about {fmtUsd(plan.about_usd)}, at most {fmtUsd(Math.ceil(plan.max_usd * 100) / 100)}.</span>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void start(plan.max_usd!)}>Start</button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => setPlan(null)}>Cancel</button>
        </div>
      ) : !running && <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void ask()}>Check again</button>}
      {said}
    </section>
  );
}

function FindDates({ calls, onSaved }: { calls: PredictionCalls; onSaved: () => void }) {
  const { busy, run, said } = useStep();
  const [found, setFound] = useState<FoundDates | null>(null);
  const look = () => run(async () => {
    const f = await calls.dates();
    if (f.found === 0) return "None of them names a date.";
    setFound(f);
    return null;
  });
  const save = (plan: string) => run(async () => {
    setFound(null);
    await calls.dates(plan);
    onSaved();
    return null;
  });
  return (
    <section className="panel" aria-label="Find dates">
      {found === null ? (
        <div className="row">
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void look()}>Find dates</button>
          <InfoTip label="Find dates">
            Reads the date a prediction names in its own words, such as “by June 2027”. It costs nothing, and you see what it found before anything is saved.
          </InfoTip>
        </div>
      ) : (
        <>
          <p className="small">{many(found.found, "prediction")} {found.found === 1 ? "names" : "name"} a date. For example:</p>
          <ul className="list-plain text-secondary text-sm">{found.examples.map((x) => <li key={x.claim} className="wrap-anywhere mb-2">{x.claim} <span className="muted">→ {fmtDate(x.until, new Date(), "UTC")}</span></li>)}</ul>
          <div className="row">
            <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void save(found.plan)}>Save the dates</button>
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => setFound(null)}>Cancel</button>
          </div>
        </>
      )}
      {said}
    </section>
  );
}
