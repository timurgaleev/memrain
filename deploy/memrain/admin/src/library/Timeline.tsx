import { tool } from "../api.ts";
import { fmtDue, fmtInt } from "../lib/format.ts";
import { useAsync } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { useListFilter } from "../components/ListFilter.tsx";
import { parseChronicle } from "../lib/tool-result.ts";
import type { ChronicleEvent } from "../lib/tool-result.ts";
import { buildHash } from "../lib/route.ts";
import { PageIntro } from "../components/PageIntro.tsx";

// #timeline           → the last 7 days
// #timeline/2026-10-01 → that day; "week" and "on this day" are view
// variants carried as a suffix (#timeline/2026-10-01~week).
type Mode = "since" | "day" | "week" | "otd";

/** The most events the server gives at once. */
const MAX = 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Today on this browser's clock. */
function today(): string {
  return new Date().toLocaleDateString("en-CA");
}

/** The last day an entry can carry: today here, or in UTC when that is already tomorrow. */
function lastDay(): string {
  const utc = new Date().toISOString().slice(0, 10);
  return utc > today() ? utc : today();
}

function parseParam(param: string | null): { mode: Mode; date: string } {
  if (!param) return { mode: "since", date: today() };
  const [date = "", variant] = param.split("~");
  if (!DATE_RE.test(date)) return { mode: "since", date: today() };
  return { mode: variant === "week" ? "week" : variant === "otd" ? "otd" : "day", date };
}

function go(mode: Mode, date: string) {
  const param = mode === "since" ? null : mode === "day" ? date : `${date}~${mode}`;
  window.location.hash = buildHash({ name: "timeline", param });
}

export function TimelinePage({ param }: { param: string | null }) {
  const { mode, date } = parseParam(param);
  const events = useAsync(async (s) => {
    if (mode === "since") {
      const since = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
      const all = parseChronicle(await tool("chronicle_since", { since, limit: MAX }, s));
      // The server answers oldest first and goes on into the future; the last seven days end today.
      const past = all.filter((e) => e.date === null || e.date.slice(0, 10) <= lastDay());
      return { rows: past.reverse(), cut: all.length === MAX && past.length === MAX };
    }
    const rows = parseChronicle(mode === "otd" ? await tool("chronicle_on_this_day", { date, limit: MAX }, s)
      : await tool("chronicle_day", { date, limit: MAX, ...(mode === "week" ? { week: true } : {}) }, s));
    return { rows, cut: rows.length === MAX };
  }, [mode, date]);

  const heading = mode === "since" ? "Since 7 days ago"
    : mode === "week" ? `Week of ${date}` : mode === "otd" ? `On this day (${date.slice(5)}) in earlier years` : date;

  return (
    <>
      <h1 className="page-title">Timeline</h1>
      <PageIntro>
        Dated events from everything Memrain holds: meetings, decisions, releases and anything else an agent recorded with a
        date. The last 7 days show the newest first.
      </PageIntro>
      <div className="filter-bar filter-wrap">
        <div className="segmented" role="group" aria-label="View">
          {([["since", "Last 7 days"], ["day", "Day"], ["week", "Week"], ["otd", "On this day"]] as const).map(([m, label]) => (
            <button key={m} className={m === mode ? "active" : ""} aria-pressed={m === mode} onClick={() => go(m, date)}>{label}</button>
          ))}
        </div>
        <label className="field field-inline">
          <span>Date</span>
          <input
            type="date"
            value={date}
            max={lastDay()}
            onChange={(e) => { if (DATE_RE.test(e.target.value)) go(mode === "since" ? "day" : mode, e.target.value); }}
          />
        </label>
      </div>

      <h2 className="section-title">{heading}</h2>
      <section className="panel">
        <Section state={events} isEmpty={(d) => d.rows.length === 0} emptyText="Nothing recorded for this period.">
          {(d) => (
            <>
              {d.cut && <div className="notice">There are more events here than this page can show: these are the first {fmtInt(MAX)}. Open a single day to see all of it.</div>}
              <EventList key={`${mode}:${date}`} rows={d.rows} />
            </>
          )}
        </Section>
      </section>
    </>
  );
}

function EventList({ rows }: { rows: ChronicleEvent[] }) {
  const { shown, search, more } = useListFilter(rows, "Find an event", (e) => `${e.summary} ${e.detail ?? ""} ${e.kind ?? ""}`);
  let lastDate: string | null = null;
  return (
    <>
    {search}
    <ol className="timeline">
      {shown.map((e, i) => {
        const showDate = e.date !== lastDate;
        lastDate = e.date;
        return (
          <li key={`${e.date}:${i}`}>
            <time className="mono muted" dateTime={e.date ?? undefined}>{showDate ? (e.date ? fmtDue(e.date) : "—") : ""}</time>
            <div>
              <div>
                {e.slug ? <a href={buildHash({ name: "page", param: e.slug })}>{e.summary || e.slug}</a> : e.summary}
                {e.kind && <span className="badge badge-read tl-kind">{e.kind.replaceAll("_", " ")}</span>}
              </div>
              {e.detail && <div className="muted small">{e.detail}</div>}
            </div>
          </li>
        );
      })}
    </ol>
    {more}
    </>
  );
}
