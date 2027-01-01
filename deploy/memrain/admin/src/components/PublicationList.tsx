import { useId, useRef, useState } from "react";
import type { AddedWork, FullTexts, ListedWork, WorkList } from "../lib/works.ts";
import { useDebounced, usePagedList } from "../hooks.ts";
import { fmtHeld, fmtInt, fmtUsd } from "../lib/format.ts";
import { InfoTip } from "./InfoTip.tsx";
import { LoadMore } from "./LoadMore.tsx";
import { Section } from "./Tile.tsx";

export interface CatalogCalls {
  list: (q: string, offset: number, repeated: boolean, signal?: AbortSignal) => Promise<WorkList>;
  /** Takes the work's new version, also over the owner's own text. */
  renew: (slug: string) => Promise<AddedWork>;
  /** Without `confirm`: how many pages it would write and the most it can cost. */
  fullTexts: (confirm: boolean) => Promise<FullTexts>;
  errorText: (e: unknown) => string;
}

const pageHref = (slug: string): string => `#page/${encodeURIComponent(slug)}`;
const pages = (n: number): string => `${fmtInt(n)} ${n === 1 ? "page" : "pages"}`;

/** The works in the catalog, newest first. Changes with `stamp`, a count of what was read or added beside it. */
export function PublicationList({ calls, excerpts, stamp, onChanged }: { calls: CatalogCalls; excerpts: number; stamp: number; onChanged: () => void }) {
  const field = useId();
  const [search, setSearch] = useState("");
  const [repeated, setRepeated] = useState(false);
  const q = useDebounced(search.trim(), 300);
  const list = usePagedList<ListedWork, WorkList>(async (cursor, _limit, signal) => {
    const page = await calls.list(q, Number(cursor ?? 0), repeated, signal ?? undefined);
    return { items: page.works, next: page.next === null ? null : String(page.next), meta: page };
  }, [q, repeated, stamp]);
  const [busy, setBusy] = useState<string | null>(null);
  const [price, setPrice] = useState<{ pages: number; estimate_usd: number } | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const meta = list.data?.meta ?? null;
  // Once there was something to search the field stays, also while a search reloads the list.
  const long = useRef(false);
  if (list.hasMore || (list.data?.items.length ?? 0) > 10) long.current = true;

  const run = async (what: string, work: () => Promise<string | null>) => {
    setBusy(what);
    setMessage(null);
    try {
      const text = await work();
      if (text !== null) setMessage({ ok: true, text });
    } catch (e) {
      setMessage({ ok: false, text: calls.errorText(e) });
    } finally {
      setBusy(null);
    }
  };
  const renew = (w: ListedWork) => run(w.slug, async () => {
    const done = await calls.renew(w.slug);
    onChanged();
    return done.status === "exists" ? `“${done.title}” is already the newest version.` : `“${done.title}” is now the newest version.`;
  });
  const ask = () => run("all", async () => {
    const out = await calls.fullTexts(false);
    setPrice({ pages: out.pages ?? 0, estimate_usd: out.estimate_usd ?? 0 });
    return null;
  });
  const fill = () => run("all", async () => {
    const out = await calls.fullTexts(true);
    setPrice(null);
    onChanged();
    const failed = (out.results ?? []).filter((r) => !r.ok).length;
    if (failed > 0) throw new Error(`${failed} of ${out.results!.length} feeds could not be read, so some texts are still missing. Press Read now to see why.`);
    return "Every text the feeds still give is stored in full.";
  });

  return (
    <>
      <h3 className="panel-subtitle">
        In the catalog{" "}
        <InfoTip label="In the catalog">
          One page per post, episode or video. A page whose text or title you changed is never overwritten: take the new
          version when you want it, and what you wrote stays below it as a note. Notes, facts and tags you add to a page do not count as a change.
        </InfoTip>
      </h3>
      {excerpts > 0 && (
        <div className="row">
          <span className="small">{fmtInt(excerpts)} {excerpts === 1 ? "work holds" : "works hold"} only the first part of the text.</span>
          {price === null ? (
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy !== null} onClick={() => void ask()}>Get the full texts</button>
          ) : (
            <>
              <span className="small">This writes up to {pages(price.pages)} again. Estimate for search: {fmtUsd(price.estimate_usd)}.</span>
              <button type="button" className="btn btn-primary btn-sm" disabled={busy !== null} onClick={() => void fill()}>{busy === "all" ? "Reading…" : "Get them"}</button>
              <button type="button" className="btn btn-secondary btn-sm" disabled={busy !== null} onClick={() => setPrice(null)}>Cancel</button>
            </>
          )}
          <InfoTip label="Full texts">
            An earlier version kept only the start of each text. A post that its feed no longer lists keeps what it has.
          </InfoTip>
        </div>
      )}
      {message && <p className={message.ok ? "setting-ok" : "setting-error"} role={message.ok ? "status" : "alert"}>{message.text}</p>}
      {(long.current || search !== "") && (
        <div className="field list-search mt-2">
          <label htmlFor={field}>Find a publication</label>
          <input id={field} type="search" value={search} autoComplete="off" spellCheck={false} maxLength={200} onChange={(e) => setSearch(e.target.value)} />
        </div>
      )}
      {(repeated || (meta?.repeated ?? 0) > 0) && (
        <label className="choice-row small">
          <input type="checkbox" checked={repeated} onChange={(e) => setRepeated(e.target.checked)} />
          Only works stored more than once{meta ? ` (${pages(meta.repeated)})` : ""}
          <InfoTip label="Stored more than once">
            Two pages for the same work, left from an earlier version. Nothing is merged by itself: open both, keep one and delete the other.
          </InfoTip>
        </label>
      )}
      <Section state={list} isEmpty={(d) => d.items.length === 0} emptyText={q !== "" ? `Nothing matches “${q}”.` : repeated ? "No work is stored more than once." : "No works yet."}>
        {(d) => (
          <>
            <ul className="feed-list">
              {d.items.map((w) => (
                <li key={w.slug} className="feed-row">
                  <div className="feed-label">
                    <a href={pageHref(w.slug)}>{w.title || w.slug}</a>
                    <div className="muted small">
                      {[w.published ? fmtHeld(w.published) : "No date", w.kind, w.feed].filter(Boolean).join(" · ")}
                      {w.link !== null && /^https?:\/\//i.test(w.link) && <>{" · "}<a href={w.link} target="_blank" rel="noopener noreferrer" aria-label={`The original of ${w.title}`}>Original</a></>}
                    </div>
                    {w.same_as.length > 0 && (
                      <div className="small">Also stored as {w.same_as.map((o, i) => <span key={o.slug}>{i > 0 && ", "}<a href={pageHref(o.slug)}>{o.title || o.slug}</a></span>)}</div>
                    )}
                  </div>
                  {w.edited && <span className="badge badge-off">Edited by you</span>}
                  {w.excerpt && !w.edited && <span className="badge badge-off">First part only</span>}
                  {(w.edited || w.excerpt) && (
                    <button type="button" className="btn btn-secondary btn-sm" disabled={busy !== null} onClick={() => void renew(w)}
                      aria-label={`${w.edited ? "Take the new version" : "Get the full text"} of ${w.title}`}>
                      {busy === w.slug ? "Reading…" : w.edited ? "Take the new version" : "Get the full text"}
                    </button>
                  )}
                </li>
              ))}
            </ul>
            <LoadMore list={list} {...(meta ? { left: meta.total - d.items.length } : {})} />
          </>
        )}
      </Section>
    </>
  );
}
