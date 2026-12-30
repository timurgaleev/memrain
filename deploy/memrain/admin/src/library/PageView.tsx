import React, { useCallback, useEffect, useRef, useState } from "react";
import { tool } from "../api.ts";
import { describeError, useAsync, useGrowingList, useNow } from "../hooks.ts";
import type { AsyncState } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { ShowMore } from "../components/LoadMore.tsx";
import { plainName } from "../components/ReviewCards.tsx";
import { isMeeting, pageName, recorderName } from "../lib/page-types.ts";
import { Markdown } from "../components/Markdown.tsx";
import { SourceLink } from "../components/SourceLink.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { RadialGraph } from "../components/RadialGraph.tsx";
import { Toast } from "../components/Toast.tsx";
import type { ToastSpec } from "../components/Toast.tsx";
import { fmtAgo, kindOfLink } from "../lib/format.ts";
import {
  ToolError, parseGetLinks, parseGetTags, parseGraphNeighbors, parsePageGet, parsePageVersions, parseTagWrite,
} from "../lib/tool-result.ts";
import type { LinkGroup } from "../lib/tool-result.ts";
import { buildHash } from "../lib/route.ts";
import { locateQuote } from "../lib/quote-find.ts";

let toastSeq = 0;

/** Whether the reader may change the tags of a page of this source; without the answer every page's tags can be changed. */
type CanTag = (sourceId: string | null) => boolean;

export function PageViewPage({ slug, quote = null, canTag }: { slug: string | null; quote?: string | null; canTag?: CanTag }) {
  if (!slug) {
    return (
      <>
        <h1 className="page-title">Page</h1>
        <div className="empty-note">No page selected. Open one from <a href="#pages">Pages</a> or press <kbd>⌘K</kbd>.</div>
      </>
    );
  }
  return <PageView key={slug} slug={slug} quote={quote} canTag={canTag} />;
}

const QUOTE_HIGHLIGHT = "cite-quote";
/** The rendered elements a markdown line break separates. */
const QUOTE_BLOCKS = "p, li, td, th, h1, h2, h3, h4, h5, h6, pre, blockquote";

/**
 * Marks `quote` in the rendered body with the CSS Custom Highlight API, which
 * paints a Range without touching the DOM React owns, and scrolls it into
 * view. A browser without the API, or a quote the body no longer holds, shows
 * the page unmarked.
 */
function useQuoteHighlight(body: React.RefObject<HTMLElement | null>, quote: string | null, rendered: unknown): void {
  useEffect(() => {
    const root = body.current;
    if (!quote || !root || typeof Highlight === "undefined" || !CSS.highlights) return;
    const nodes: Text[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
    const blockOf = (n: Text) => n.parentElement?.closest(QUOTE_BLOCKS) ?? null;
    const starts = nodes.flatMap((n, i) => (i > 0 && blockOf(n) !== blockOf(nodes[i - 1]!) ? [i] : []));
    const span = locateQuote(nodes.map((n) => n.data), quote, starts);
    if (!span) return;
    const range = document.createRange();
    range.setStart(nodes[span.start[0]]!, span.start[1]);
    range.setEnd(nodes[span.end[0]]!, span.end[1]);
    CSS.highlights.set(QUOTE_HIGHLIGHT, new Highlight(range));
    nodes[span.start[0]]!.parentElement?.scrollIntoView({ block: "center" });
    return () => { CSS.highlights.delete(QUOTE_HIGHLIGHT); };
  }, [body, quote, rendered]);
}

function PageView({ slug, quote, canTag }: { slug: string; quote: string | null; canTag: CanTag | undefined }) {
  const now = useNow(30_000);
  const page = useAsync(async (s) => parsePageGet(await tool("page_get", { slug }, s)), [slug]);
  const tags = useAsync(async (s) => parseGetTags(await tool("get_tags", { slug }, s)), [slug]);
  const links = useAsync(async (s) => parseGetLinks(await tool("get_links", { slug, limit: 200 }, s)), [slug]);
  const versions = useGrowingList(async (limit, s) => parsePageVersions(await tool("page_versions", { slug, limit }, s)), [slug], { start: 10, max: 200 });
  const neighbors = useAsync(async (s) => parseGraphNeighbors(await tool("graph_neighbors", { slug, direction: "both", limit: 20 }, s)), [slug]);
  const [raw, setRaw] = useState(false);
  const [openVersion, setOpenVersion] = useState<number | null>(null);
  const body = useRef<HTMLDivElement>(null);

  const p = page.data?.kind === "page" ? page.data : null;
  useQuoteHighlight(body, quote, raw ? null : p?.page.markdown_body);
  const title = p?.page.title || plainName(slug);

  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb">
        <a href="#pages">Pages</a>
        <span aria-hidden="true">/</span>
        <span className="mono">{slug}</span>
      </nav>
      <div className="page-head">
        <h1 className="page-title">{title}</h1>
        <div className="page-actions">
          <SourceLink url={p?.page.source_url} className="btn btn-secondary btn-sm" />
          <a className="btn btn-secondary btn-sm" href={buildHash({ name: "entity", param: slug })}>Facts</a>
          <a className="btn btn-secondary btn-sm" href={buildHash({ name: "graph", param: slug })}>Graph</a>
        </div>
      </div>

      <div className="page-layout">
        <div className="page-main">
          {page.data === null && page.error instanceof ToolError && page.error.code === "not_found" ? (
            <div className="panel">
              <p>There is no page with this name. Another page may link to it before anybody has written it.</p>
              <p><a href="#pages">All pages</a></p>
            </div>
          ) : <Section state={page}>
            {(d) => d.kind === "ambiguous" ? (
              <div className="panel">
                <h2 className="panel-title">“{slug}” matches more than one page</h2>
                {d.candidates.length === 0 ? <div className="empty-note">No candidates were returned.</div> : (
                  <ul className="link-list">
                    {d.candidates.map((c) => <li key={c}><a href={buildHash({ name: "page", param: c })} className="mono">{c}</a></li>)}
                  </ul>
                )}
              </div>
            ) : (
              <article className="panel">
                <div className="meta-row">
                  {d.page.type && <span className="badge badge-read" title={d.page.type}>{pageName(d.page)}</span>}
                  {isMeeting(d.page.type, d.page.slug) && <span className="muted">{recorderName(d.page.slug.startsWith("voicenotes/") ? "voicenotes" : d.page.connector)}</span>}
                  {d.quarantined && <span className="badge badge-admin" title="Set aside: search and answers leave this page out">set aside</span>}
                  <span className="muted">version {d.version}</span>
                  {d.page.updated_at && <span className="muted" title={d.page.updated_at}>updated {fmtAgo(d.page.updated_at, now)}</span>}
                  {d.page.source_id && <span className="muted">in <span title={d.page.source_id}>{d.page.source_id === "default" ? "Main notes" : plainName(d.page.source_id)}</span></span>}
                  {d.page.source_note && <span className="muted">no link to the original <InfoTip label="No link to the original">{d.page.source_note}</InfoTip></span>}
                  <span className="spacer" />
                  <div className="segmented segmented-sm" role="group" aria-label="How to show the text">
                    <button className={!raw ? "active" : ""} aria-pressed={!raw} onClick={() => setRaw(false)}>Formatted</button>
                    <button className={raw ? "active" : ""} aria-pressed={raw} onClick={() => setRaw(true)}>As written</button>
                  </div>
                </div>
                {raw ? <pre className="raw">{d.page.markdown_body}</pre> : <div ref={body}><Markdown source={d.page.markdown_body} title={title} /></div>}
              </article>
            )}
          </Section>}

          <h2 className="section-title">Earlier versions</h2>
          <section className="panel">
            <Section state={versions} isEmpty={(d) => d.length === 0} emptyText="No earlier versions recorded.">
              {(rows) => (
                <>
                <ul className="versions">
                  {rows.map((v, i) => (
                    <li key={`${v.version_n ?? "x"}:${i}`}>
                      <div className="version-row">
                        <span>Version {v.version_n ?? "?"}</span>
                        <span className="muted">{v.written_by ? <span title={v.written_by}>by {plainName(v.written_by)}</span> : "writer not recorded"}</span>
                        <span className="muted" title={v.written_at ?? undefined}>{fmtAgo(v.written_at, now)}</span>
                        <span className="spacer" />
                        <button className="btn-link" disabled={v.version_n === null} aria-expanded={openVersion === i} onClick={() => setOpenVersion(openVersion === i ? null : i)}>
                          {openVersion === i ? "Hide" : "View"}
                        </button>
                      </div>
                      {openVersion === i && v.version_n !== null && (
                        <div className="version-body">
                          <VersionBody slug={slug} version={v.version_n} />
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
                <ShowMore list={versions} shown={rows.length} />
                </>
              )}
            </Section>
          </section>
        </div>

        <aside className="page-side">
          <section className="panel">
            <h2 className="panel-title">Tags</h2>
            <TagEditor slug={slug} state={tags} locked={canTag !== undefined && (p === null || !canTag(p.page.source_id))} />
          </section>

          <section className="panel">
            <h2 className="panel-title">Linked pages</h2>
            <Section state={neighbors} isEmpty={(d) => d.length === 0} emptyText="No links to or from this page.">
              {(edges) => <RadialGraph center={slug} edges={edges} mini />}
            </Section>
          </section>

          <section className="panel">
            <h2 className="panel-title">Links</h2>
            <Section state={links} isEmpty={(d) => d.every((g) => g.links.length === 0)} emptyText="No links recorded.">
              {(groups) => <LinkGroups slug={slug} groups={groups} />}
            </Section>
          </section>
        </aside>
      </div>
    </>
  );
}

function VersionBody({ slug, version }: { slug: string; version: number }) {
  const state = useAsync(async (signal) => {
    const result = parsePageGet(await tool("page_get", { slug, version }, signal));
    if (result.kind !== "page") throw new Error("The requested version could not be loaded.");
    return result;
  }, [slug, version]);
  return <Section state={state}>{(result) => <Markdown source={result.page.markdown_body} title="" />}</Section>;
}

function LinkGroups({ slug, groups }: { slug: string; groups: LinkGroup[] }) {
  const sorted = [...groups].filter((g) => g.links.length > 0)
    .sort((a, b) => a.direction.localeCompare(b.direction) || a.type.localeCompare(b.type));
  return (
    <div className="link-groups">
      {sorted.map((g) => (
        <div key={`${g.direction}:${g.type}`} className="link-group">
          <div className="link-group-head">
            <span>{kindOfLink(g.type)}</span>
            <span className="muted">{g.direction === "outbound" ? "from this page" : "to this page"} · {g.links.length}</span>
          </div>
          <ul className="link-list compact">
            {g.links.map((l) => {
              const other = g.direction === "outbound" ? l.target_slug : l.source_slug;
              const target = other === slug ? (g.direction === "outbound" ? l.source_slug : l.target_slug) : other;
              return (
                <li key={`${l.id}:${target}`}>
                  <a href={buildHash({ name: "page", param: target })} title={l.context ? `${target}: ${l.context}` : target}>{plainName(target)}</a>
                  {l.confidence !== null && l.confidence < 1 && <span className="muted ll-meta">{l.confidence.toFixed(2)}</span>}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}

/** `locked`: the tags are shown, not changed. */
function TagEditor({ slug, state, locked }: { slug: string; state: AsyncState<string[]>; locked: boolean }) {
  const [tags, setTags] = useState<string[] | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState<ToastSpec | null>(null);

  useEffect(() => { if (state.data) setTags(state.data); }, [state.data]);
  const closeToast = useCallback(() => setToast(null), []);

  const write = async (name: "add_tag" | "remove_tag", tag: string): Promise<boolean> => {
    setBusy(true);
    setError("");
    try {
      parseTagWrite(await tool(name, { slug, tag }));
      setTags((prev) => {
        const base = prev ?? [];
        return name === "add_tag" ? (base.includes(tag) ? base : [...base, tag]) : base.filter((t) => t !== tag);
      });
      return true;
    } catch (e) {
      setError(describeError(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    const tag = draft.trim();
    if (tag === "" || tags?.includes(tag)) return;
    if (await write("add_tag", tag)) {
      setDraft("");
      setToast({ id: ++toastSeq, message: `Added tag “${tag}”.`, actionLabel: "Undo", onAction: () => { void write("remove_tag", tag); } });
    }
  };

  const remove = async (tag: string) => {
    if (await write("remove_tag", tag)) {
      setToast({ id: ++toastSeq, message: `Removed tag “${tag}”.`, actionLabel: "Undo", onAction: () => { void write("add_tag", tag); } });
    }
  };

  if (tags === null) {
    return <Section state={state}>{() => null}</Section>;
  }
  return (
    <>
      {tags.length === 0 ? <div className="empty-note">No tags.</div> : (
        <ul className="tags">
          {tags.map((t) => (
            <li key={t} className="tag">
              <span>{t}</span>
              {!locked && <button className="tag-x" aria-label={`Remove tag ${t}`} disabled={busy} onClick={() => remove(t)}>×</button>}
            </li>
          ))}
        </ul>
      )}
      {!locked && <form className="tag-add" onSubmit={add}>
        <input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Add a tag" aria-label="New tag" maxLength={100} disabled={busy} />
        <button className="btn btn-secondary btn-sm" type="submit" disabled={busy || draft.trim() === ""}>Add</button>
      </form>}
      {error && <div className="error-text small">{error}</div>}
      <Toast toast={toast} onClose={closeToast} />
    </>
  );
}
