import React, { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { tool } from "../api.ts";
import { describeError, useAsync } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { Highlight } from "../components/Highlight.tsx";
import { SourceLink } from "../components/SourceLink.tsx";
import { parseSearch } from "../lib/tool-result.ts";
import type { SearchResult } from "../lib/tool-result.ts";
import { plainSnippet } from "../lib/markdown.ts";
import { hitQuote } from "../lib/page-parts.ts";
import { buildHash } from "../lib/route.ts";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";

const K = 20;
const MAX_OFFSET = 100;

function Snippet({ content, query }: { content: string; query: string }) {
  const text = useMemo(() => plainSnippet(content), [content]);
  return <p className="hit-snippet"><Highlight text={text} query={query} /></p>;
}

/** `children`: what the panel that shows it adds at the foot of the page. */
export function SearchPage({ query, children }: { query: string | null; children?: ReactNode }) {
  const q = (query ?? "").trim();
  const [draft, setDraft] = useState(q);
  const [meetings, setMeetings] = useState(false);
  const kind = meetings ? { kind: "meeting" } : {};
  /** The later batches; an unfinished one stands last, and the next answer takes its place. */
  const [later, setLater] = useState<SearchResult[]>([]);
  const [more, setMore] = useState<{ status: "idle" | "loading" | "done" | "error"; error: string }>({ status: "idle", error: "" });
  /** A higher `n` starts the search over with nothing left on the page; `reordered`: because a later batch came in another order. */
  const [start, setStart] = useState({ n: 0, reordered: false });

  useEffect(() => { setDraft(q); setStart((s) => ({ ...s, reordered: false })); }, [q, meetings]);
  const first = useAsync(async (signal) => parseSearch(await tool("search", { q, k: K, ...kind }, signal)), [q, meetings, start.n], { enabled: q !== "" });

  // Later batches belong to the first one they were asked after: a new search drops them and the one still on its way.
  const batch = useRef<AbortController | null>(null);
  const dropLater = () => { batch.current?.abort(); setLater([]); setMore({ status: "idle", error: "" }); };
  useEffect(() => { dropLater(); return () => batch.current?.abort(); }, [q, meetings, start.n, first.updatedAt]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const next = draft.trim();
    if (next === "") return;
    if (next === q) { setStart((s) => ({ ...s, reordered: false })); dropLater(); first.reload(); }
    else window.location.hash = buildHash({ name: "search", param: next });
  };

  const finished = later.filter((b) => b.state !== "incomplete");
  const offset = (first.data?.hits.length ?? 0) + finished.reduce((n, b) => n + b.hits.length, 0);

  const loadMore = async () => {
    if (offset > MAX_OFFSET) return;
    const c = batch.current = new AbortController();
    setMore({ status: "loading", error: "" });
    try {
      const r = parseSearch(await tool("search", { q, k: K, offset, ...kind }, c.signal));
      if (c.signal.aborted) return;
      // Access went away meanwhile: nothing found before stays, and the first batch asked again says so.
      if (r.state === "no_sources") { setStart((s) => ({ n: s.n + 1, reordered: false })); return; }
      // Without its paid steps a search ranks another way, so its pages do not continue the ones shown. Once only: the
      // first page may never need the refused step.
      if (r.state === "ok" && r.notice !== first.data?.notice && !start.reordered) { setStart((s) => ({ n: s.n + 1, reordered: true })); return; }
      setLater([...finished, r]);
      setMore(r.state === "incomplete" ? { status: "error", error: "The search did not finish." } : { status: r.hits.length < K ? "done" : "idle", error: "" });
    } catch (e) {
      if (!c.signal.aborted) setMore({ status: "error", error: describeError(e) });
    }
  };

  // A batch found by words alone is ranked its own way, so it may name a row again.
  const seen = new Set<string>();
  const hits = [...(first.data?.hits ?? []), ...later.flatMap((b) => b.hits)].filter((h) => !seen.has(h.chunkId) && seen.add(h.chunkId));
  const notice = first.data?.notice ?? later.find((b) => b.notice)?.notice;

  return (
    <>
      <h1 className="page-title">Search</h1>
      <PageIntro>
        Find anything in your pages by its meaning or its exact words.{" "}
        <InfoTip label="Cost of a search">Word matches are free. Other costs depend on the search settings.</InfoTip>
      </PageIntro>
      <form className="search-form" onSubmit={submit} role="search">
        <input
          type="search"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Search page text…"
          aria-label="Search query"
          maxLength={200}
          autoFocus
        />
        <button className="btn btn-primary" type="submit" disabled={draft.trim() === ""}>Search</button>
      </form>
      <label className="checkbox-label mt-2">
        <input type="checkbox" checked={meetings} onChange={(e) => setMeetings(e.target.checked)} /> Only meetings
      </label>

      {q === "" ? (
        <div className="empty-note">Type a word, a name or a question.</div>
      ) : (
        <Section
          state={first}
          isEmpty={(d) => d.hits.length === 0}
          emptyText={first.data?.state === "incomplete" ? (
            <>The search did not finish. <button type="button" className="btn-link" onClick={first.reload}>Try again</button></>
          ) : first.data?.state === "no_sources" ? "There is no source to search yet."
            : first.data?.notice ? <>No page has the words “{q}”. {first.data.notice}</> : `No results for “${q}”.`}
        >
          {(d) => (
            <>
              {d.hint && <div className="notice">{d.hint}</div>}
              {start.reordered && <div className="notice">The order of the results changed, so the list starts again.</div>}
              {notice && <div className="notice">{notice}</div>}
              {d.state === "incomplete" && <div className="notice">Part of the search did not finish, so a page may be missing here. <button type="button" className="btn-link" onClick={first.reload}>Try again</button></div>}
              <ol className="hits">
                {hits.map((h, i) => (
                  <li key={`${h.chunkId}:${i}`} className="hit">
                    <div className="hit-head">
                      {h.slug ? (
                        <a href={buildHash({ name: "page", param: h.slug, quote: hitQuote(h.content, h.title ?? "", q) })} className="hit-title">{h.title || h.slug}</a>
                      ) : (
                        <span className="hit-title">{h.title || "Untitled source"}</span>
                      )}
                      <SourceLink url={h.source_url} title={h.title || h.slug || undefined} />
                    </div>
                    <div className="hit-path mono">{h.slug ?? h.sourcePath}</div>
                    <Snippet content={h.content} query={q} />
                  </li>
                ))}
              </ol>
              {more.status === "error" && <div className="tile-error"><span>{more.error}</span></div>}
              {more.status !== "done" && offset > MAX_OFFSET && <p className="muted small">These are the {hits.length} best matches. Add a word to narrow the search.</p>}
              {more.status !== "done" && d.hits.length >= K && offset <= MAX_OFFSET && (
                <button className="btn btn-secondary" onClick={loadMore} disabled={more.status === "loading"}>
                  {more.status === "loading" ? "Loading…" : more.status === "error" ? "Try again" : "More results"}
                </button>
              )}
            </>
          )}
        </Section>
      )}

      {children}
    </>
  );
}
