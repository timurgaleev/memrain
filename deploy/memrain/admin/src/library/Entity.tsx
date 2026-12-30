import { useState } from "react";
import { tool } from "../api.ts";
import { describeError, useGrowingList, useNow } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { ShowMore } from "../components/LoadMore.tsx";
import { plainName } from "../components/ReviewCards.tsx";
import { fmtAgo, fmtDue } from "../lib/format.ts";
import { parseEntityRecall, parseFacts, parseRecall } from "../lib/tool-result.ts";
import type { Fact } from "../lib/tool-result.ts";
import { buildHash } from "../lib/route.ts";
import { PageIntro } from "../components/PageIntro.tsx";
import { PageFinder } from "./PageFinder.tsx";
import { InfoTip } from "../components/InfoTip.tsx";

export function EntityPage({ slug }: { slug: string | null }) {
  if (!slug) {
    return (
      <>
        <h1 className="page-title">
          Facts{" "}
          <InfoTip label="Facts">
            A fact is one short claim, such as “Alice leads the launch project”, with its date and the page it came from.
          </InfoTip>
        </h1>
        <PageIntro>What Memrain knows about one person, company, project or topic.</PageIntro>
        <PageFinder view="entity" label="Find a person, company, project or topic" />
      </>
    );
  }
  return <EntityView key={slug} slug={slug} />;
}

function day(iso: string | null): string {
  return iso ? fmtDue(iso) : "—";
}

function EntityView({ slug }: { slug: string }) {
  const now = useNow(30_000);
  const [focusDraft, setFocusDraft] = useState("");
  const [focus, setFocus] = useState("");
  const recall = useGrowingList(async (limit, s) => parseEntityRecall(await tool("entity_recall", {
    slug, fact_limit: limit, timeline_limit: limit, ...(focus ? { query: focus } : {}),
  }, s)), [slug, focus], { start: 50, max: 200 });
  const superseded = useGrowingList(async (limit, s) => parseFacts(await tool("fact_supersessions", { entity_slug: slug, limit }, s), "supersessions"), [slug], { start: 50, max: 500 });

  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb">
        <a href="#entity">Facts</a>
        <span aria-hidden="true">/</span>
        <span className="mono">{slug}</span>
      </nav>
      <div className="page-head">
        <h1 className="page-title">{recall.data?.page?.title || plainName(slug)}</h1>
        <div className="page-actions">
          <a className="btn btn-secondary btn-sm" href={buildHash({ name: "page", param: slug })}>Page</a>
          <a className="btn btn-secondary btn-sm" href={buildHash({ name: "graph", param: slug })}>Graph</a>
        </div>
      </div>

      <form className="search-form" onSubmit={(e) => { e.preventDefault(); setFocus(focusDraft.trim()); }}>
        <input
          value={focusDraft}
          onChange={(e) => setFocusDraft(e.target.value)}
          placeholder="Show facts about a topic first"
          aria-label="Topic"
          maxLength={200}
        />
        <button className="btn btn-secondary" type="submit">Show</button>
        <InfoTip label="Facts about a topic">Finds facts by meaning, not only by the same words. Each search costs a fraction of a cent.</InfoTip>
        {focus && <button className="btn-link" type="button" onClick={() => { setFocus(""); setFocusDraft(""); }}>Clear</button>}
      </form>

      <h2 className="section-title">Facts{focus ? `: “${focus}” first` : ""}</h2>
      <section className="panel">
        <Section state={recall} isEmpty={(d) => d.facts.length === 0} emptyText="No facts yet.">
          {(d) => (
            <>
              {d.pendingConsolidation !== null && d.pendingConsolidation > 0 && (
                <div className="notice">{d.pendingConsolidation} new {d.pendingConsolidation === 1 ? "fact waits" : "facts wait"} to be merged with the older ones. That happens by itself.</div>
              )}
              <FactsTable facts={d.facts} />
              <ShowMore list={recall} shown={d.facts.length} />
            </>
          )}
        </Section>
      </section>

      <h2 className="section-title">Timeline</h2>
      <section className="panel">
        <Section state={recall} isEmpty={(d) => d.timeline.length === 0} emptyText="No dated events yet.">
          {(d) => (
            <>
            <ol className="timeline">
              {d.timeline.map((t, i) => (
                <li key={`${t.id}:${i}`}>
                  <time className="mono muted" dateTime={t.occurred_at ?? undefined}>{day(t.occurred_at)}</time>
                  <div>
                    <div>{t.event}</div>
                    {t.detail && <div className="muted small">{t.detail}</div>}
                    {t.source_label && <div className="muted small mono">{t.source_label}</div>}
                  </div>
                </li>
              ))}
            </ol>
            <ShowMore list={recall} shown={d.timeline.length} />
            </>
          )}
        </Section>
      </section>

      <h2 className="section-title">Facts that changed</h2>
      <section className="panel">
        <Section state={superseded} isEmpty={(d) => d.length === 0} emptyText="No fact has been replaced by a newer one.">
          {(rows) => (
            <>
            <div className="table-wrap">
              <table className="stack-table">
                <thead><tr><th>Before</th><th>Saved</th><th>Now</th></tr></thead>
                <tbody>
                  {rows.map((f) => (
                    <tr key={f.id}>
                      <th scope="row" className="muted strike-soft">{f.fact}</th>
                      <td data-label="Saved" className="muted" title={f.written_at ?? undefined}>{fmtAgo(f.written_at, now)}</td>
                      <td data-label="Now">{f.superseded_by ? <Successor id={f.superseded_by} /> : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <ShowMore list={superseded} shown={rows.length} />
            </>
          )}
        </Section>
      </section>
    </>
  );
}

function FactsTable({ facts }: { facts: Fact[] }) {
  return (
    <div className="table-wrap">
      <table className="stack-table">
        <thead>
          <tr><th>Fact</th><th className="num">Sure</th><th>Kind</th><th>True from</th><th>Who sees it</th><th>Saved</th></tr>
        </thead>
        <tbody>
          {facts.map((f) => (
            <tr key={f.id}>
              <th scope="row" className="fact-cell">
                {f.fact}
                {f.source_slug && <a className="muted small mono fact-source" href={buildHash({ name: "page", param: f.source_slug })}>{f.source_slug}</a>}
              </th>
              <td data-label="Sure" className="num">{f.confidence === null ? "—" : `${Math.round(f.confidence * 100)}%`}</td>
              <td data-label="Kind">{f.kind ?? "—"}</td>
              <td data-label="True from">{f.valid_from || f.valid_until ? `${day(f.valid_from)}${f.valid_until ? ` until ${day(f.valid_until)}` : ""}` : "—"}</td>
              <td data-label="Who sees it">{f.visibility === "world" ? "Everyone who reads the source" : f.visibility === "private" ? "Its owner only" : f.visibility ?? "—"}</td>
              <td data-label="Saved">{day(f.written_at)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Successor({ id }: { id: string }) {
  const [state, setState] = useState<{ status: "idle" | "loading" | "ok" | "error"; fact: Fact | null; error: string }>({ status: "idle", fact: null, error: "" });
  const load = async () => {
    setState({ status: "loading", fact: null, error: "" });
    try {
      const fact = parseRecall(await tool("recall", { id }));
      setState({ status: "ok", fact, error: "" });
    } catch (e) {
      setState({ status: "error", fact: null, error: describeError(e) });
    }
  };
  if (state.status === "ok") return <span>{state.fact?.fact ?? <span className="muted">The newer fact is gone.</span>}</span>;
  return (
    <span>
      <button className="btn-link" onClick={load} disabled={state.status === "loading"}>
        {state.status === "loading" ? "Loading…" : "Show the newer fact"}
      </button>
      {state.status === "error" && <span className="error-text small"> {state.error}</span>}
    </span>
  );
}
